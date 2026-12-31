// Production local-git registrar for the #399 Files/Source Control slice.
//
// Every operation is scope-bound through the M10 channel gate and re-proven
// here against the worktree service's canonical roots: the envelope resource
// (kind `worktree`, id, live worktree generation) must match a registered
// ready worktree, and every WorkspacePath must pin that same root (cross-
// worktree substitution is refused).
//
// Git runs through the bounded, argv-only runner the worktree service uses
// (`LC_ALL=C`, `GIT_TERMINAL_PROMPT=0`, `GIT_OPTIONAL_LOCKS=0`, fixed time and
// output budgets) with `--` before pathspecs and NUL-delimited machine formats
// so newline/control-containing filenames stay representable. Remote URLs are
// credential-redacted before any error message, log, or DTO. Checkpoints are
// namespaced refs under `refs/adea/checkpoints/<worktreeId>/` built through a
// temporary index — they never dirty the branch or the real index — and
// restore is an explicit plan/commit pair, never automatic.
import { ExpiringMap } from '../bounded-map'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { chmod, copyFile, lstat, mkdtemp, open, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'

import type {
  DevCommand,
  DevError,
  DevOperation,
  DevRuntimePage,
  DiffHunk,
  GitCheckpoint,
  GitCommit,
  GitFetchResult,
  GitPushResult,
  GitStatus,
  MutationPlan,
  Scope,
} from '../../../../../../packages/types/src/dev-runtime'
import { devOperationDecoders } from '../../../../../../packages/types/src/dev-runtime'
import type { ChannelAuthority } from '../channel/authority'
import { httpCredentialRefusal } from '../connections/transport-env'
import { classifyPushFailure } from '../github/register'
import {
  GIT_CHILD_TIMEOUT_MS,
  GIT_HOOKED_TIMEOUT_MS,
  runGit,
  runGitChecked,
} from '../worktrees/git-run'
import {
  directoryIdentity,
  gitRootOf,
  sameIdentity,
  type FileIdentityValue,
} from '../worktrees/identity'
import {
  createWorktreeStatusWatcher,
  type OpenWatcher,
  type Scheduler,
  type StatusWatchEvent,
  type StatusWatcherSnapshot,
  type WorktreeStatusWatcher,
} from './status-watcher'
import { sha256Text } from '../sha256-text'
import { devError } from '../dev-error'

const NUL = '\u0000'
const CHECKPOINT_REF_PREFIX = 'refs/adea/checkpoints/'
/** The checkpoint id a namespaced ref carries. */
function checkpointIdOfRef(ref: string): string {
  return ref.slice(ref.lastIndexOf('/') + 1)
}

/** The branch GitButler keeps checked out where it manages a checkout. */
const GITBUTLER_WORKSPACE = 'gitbutler/workspace'

const PLAN_TTL_MS = 10 * 60_000
const STATUS_PAGE_MAX = 500
const HISTORY_PAGE_MAX = 500
const DIFF_PAGE_MAX = 10_000
const DIFF_OUTPUT_BUDGET = 8 * 1024 * 1024
/** A listing with a line for every file (the index, or a status with everything untracked): a
 *  repository of 100,000 files is past the 10 MiB a git child may print by default. */
const REPO_LISTING_BUDGET = 128 * 1024 * 1024
const PATHSPEC_MAX = 1000
const COMMIT_MESSAGE_MAX = 10_000
const HUNK_PLAN_MAX = 200
const HUNK_PATCH_BUDGET = 4 * 1024 * 1024

/** The narrow worktree-service seam the composition root populates from
 *  `service.getWorktree(scope, id)`. */
type GitWorktreeContext = Readonly<{
  canonicalRoot: string
  rootIdentity: FileIdentityValue
  generation: number
  lifecycle: string
  /** The registered repository, when the worktree belongs to one (push results name it). */
  repoId?: string
}>

export type GitRegistrarInput = {
  authority: ChannelAuthority
  /** GitButler mode (worktrees OFF): GitButler owns commits and branches in the main checkout, so
   *  Adea's own commit, checkout (new worktree) and merge-back throw here instead of running. */
  gitButlerGuard?: (action: 'commit' | 'checkout' | 'merge', repoRoot?: string) => void
  scope: Scope
  /** Fail-closed resolution of the live worktree record. */
  resolveWorktree(worktreeId: string): GitWorktreeContext | undefined
  /** Workspace connections (ADR 0012): env for a credentialed fetch child,
   *  resolved through the active workspace's git hosting binding. A bound
   *  connection that cannot be used throws (fails closed). */
  resolveRemoteEnv?: import('../connections/transport-env').GitRemoteEnvResolver
  now?: () => number
  /** Watcher-driven status invalidation (#399 residue): the production
   *  construction builds one bounded watcher per ready worktree (see the
   *  "Watcher-driven status invalidation" spec section). Absent seams use the
   *  module's production defaults — recursive `fs.watch` through
   *  `openRecursiveFsWatcher` and the `setTimeout` scheduler; a platform that
   *  cannot watch degrades (typed `mode: 'degraded'`), never throws. */
  watcher?: {
    /** Overrides the production recursive handle factory (tests script one). */
    openWatcher?: OpenWatcher
    /** Overrides the production setTimeout scheduler (tests script one). */
    schedule?: Scheduler
  }
  /** Watcher lifecycle events fan out here (the composition wires the shell
   *  event bus, so invalidations ride the gateway's authenticated SSE
   *  stream); secret-free by construction. */
  onWatcherEvent?: (event: StatusWatchEvent) => void
}

/** The composed watcher lane's surface: lifecycle snapshots, the manual
 *  invalidation lane, and host teardown. Read-only truth — the lane serves
 *  nothing; `dev.git.status` stays authoritative and stateless. */
export type GitStatusWatcherView = Readonly<{
  /** The watcher snapshot for a worktree, or undefined once the worktree
   *  stopped being ready (close/archive) and the watcher was discarded. */
  snapshot(worktreeId: string): StatusWatcherSnapshot | undefined
  /** Manual invalidation (the mutation lane that already knows the tree
   *  moved); a no-op for an unknown or stopped watcher. */
  invalidate(worktreeId: string): void
  /** Closes the watchers whose worktree is gone or no longer ready. */
  prune(): void
  /** Closes every watcher (host teardown); restartable via the dispatch
   *  path's reconcile. */
  stopAll(): void
}>

/** Remote URLs are redacted before any error message enters a DTO or log;
 *  embedded user-info is removed, namespace paths are preserved. */
function redactCredentials(text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)([^\s/@]+)@/gi, '$1<redacted>@')
}

function cursorOf(offset: number): string {
  return Buffer.from(String(offset)).toString('base64url')
}

function offsetOf(cursor: unknown): number {
  const decoded = Number(Buffer.from(String(cursor), 'base64url').toString('utf8'))
  if (!Number.isSafeInteger(decoded) || decoded < 0)
    throw devError('not_found', 'unknown listing cursor')
  return decoded
}

/** Fixed leading config: porcelain output keeps non-ASCII and
 *  control-character filenames as raw UTF-8 (never C-quoted). */
const PATHSAFE_CONFIG = ['-c', 'core.quotepath=off'] as const
/** A path names one file or folder, so wildcards in a file's name never select other files. */
const LITERAL_PATHS = '--literal-pathspecs'

/** `git log` as the parser reads it: `log.showSignature` prints lines ahead of the format, and
 *  `i18n.logOutputEncoding` would write names and subjects in another encoding. */
const PLAIN_LOG_CONFIG = [
  '-c',
  'log.showSignature=false',
  '-c',
  'i18n.logOutputEncoding=UTF-8',
] as const

/** The one diff shape the parser reads, whatever the person's `diff.*` configuration says. A
 *  `textconv` filter or `diff.submodule=diff` would print lines that are not the file's own. */
const DIFF_FORMAT = [
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--submodule=short',
  '--src-prefix=a/',
  '--dst-prefix=b/',
  '--unified=3',
] as const

/** Names as the worktree's own, and only what lies in it: a project can be a folder of a repository. */
const RELATIVE = '--relative'

/** Where a worktree's root lies in its repository, as `packages/app/`; empty for a repository's own
 *  root, undefined when it has no Git. */
function folderInRepository(canonicalRoot: string): string | undefined {
  const gitRoot = gitRootOf(canonicalRoot)
  if (gitRoot === undefined) return undefined
  const folder = relative(gitRoot, canonicalRoot).replaceAll('\\', '/')
  return folder === '' ? '' : `${folder}/`
}

/** Status names every file from the repository's root: these are the ones in `folder`, named from it. */
function withinFolder(records: readonly StatusRecord[], folder: string): StatusRecord[] {
  return records.flatMap(({ origPath, ...record }) =>
    record.path.startsWith(folder)
      ? [
          {
            ...record,
            path: record.path.slice(folder.length),
            ...(origPath?.startsWith(folder) ? { origPath: origPath.slice(folder.length) } : {}),
          },
        ]
      : []
  )
}

/** Budget for one ignored-directory answer: small, it only gates a watcher filter. */
const IGNORED_DIRECTORY_TIMEOUT_MS = 5_000

/**
 * Whether everything under a worktree-relative directory is invisible to
 * `git status`: git ignores the directory itself (a parent's exclusion cannot
 * be re-included, so nothing beneath shows as untracked) and the index tracks
 * no file beneath it (a force-added `dist/index.js` still reports edits).
 * Any doubt (an error, a timeout, an oversized listing) answers false, so the
 * status watcher keeps invalidating.
 */
async function gitDirectoryIgnored(canonicalRoot: string, directory: string): Promise<boolean> {
  const options = {
    cwd: canonicalRoot,
    timeoutMs: IGNORED_DIRECTORY_TIMEOUT_MS,
    maxOutputBytes: 64 * 1024,
  }
  try {
    const ignored = await runGit(
      [...PATHSAFE_CONFIG, 'check-ignore', '-q', '--', `${directory}/`],
      options
    )
    if (ignored.exitCode !== 0) return false
    const tracked = await runGit(
      [LITERAL_PATHS, ...PATHSAFE_CONFIG, 'ls-files', '-z', '--cached', '--', directory],
      options
    )
    return tracked.exitCode === 0 && tracked.stdout.length === 0
  } catch {
    return false
  }
}

// ─── Porcelain parsing ──────────────────────────────────────────────────────

/** Git reports an untracked repository inside this one as a folder, `vendor/lib/`. */
function withoutTrailingSlash(path: string): string {
  return path.endsWith('/') ? path.slice(0, -1) : path
}

type StatusRecord = { x: string; y: string; path: string; origPath?: string }

/** `git status --porcelain=v1 -z` records: `XY <path>` NUL, plus a trailing
 *  NUL field carrying the ORIGINAL path for renames/copies. */
export function parsePorcelainZ(stdout: string): { branchLine?: string; records: StatusRecord[] } {
  const fields = stdout.split(NUL)
  const records: StatusRecord[] = []
  let branchLine: string | undefined
  let index = 0
  if (fields[0]?.startsWith('## ')) {
    branchLine = fields[0]
    index = 1
  }
  for (; index < fields.length; index += 1) {
    const field = fields[index]
    if (field === undefined || field.length === 0) continue
    if (field.startsWith('## ')) {
      branchLine = field
      continue
    }
    if (field.length < 4) continue
    const x = field[0] as string
    const y = field[1] as string
    const path = field.slice(3)
    if (x === 'R' || x === 'C') {
      const orig = fields[index + 1]
      index += 1
      records.push({ x, y, path, ...(orig !== undefined ? { origPath: orig } : {}) })
    } else {
      records.push({ x, y, path: withoutTrailingSlash(path) })
    }
  }
  return { branchLine, records }
}

/** One porcelain v2 line split off its front: the first `count` space-separated fields and the rest
 *  of the line verbatim (a path can carry spaces). A line too short for `count` yields undefined. */
function splitV2Fields(line: string, count: number): [string[], string] | undefined {
  const fields: string[] = []
  let start = 0
  for (let at = 0; at < count; at += 1) {
    const space = line.indexOf(' ', start)
    if (space === -1) return undefined
    fields.push(line.slice(start, space))
    start = space + 1
  }
  return [fields, line.slice(start)]
}

/** Porcelain v1 order: tracked entries (unmerged and renamed included) by path, then untracked
 *  entries by path, each in git's bytewise order. `Buffer.compare` keeps that order exactly; UTF-16
 *  code units would not for astral characters. */
function inPorcelainV1Order(records: StatusRecord[]): StatusRecord[] {
  return records
    .map((record) => ({
      record,
      key: Buffer.from(record.path, 'utf8'),
      untracked: record.x === '?',
    }))
    .toSorted(
      (left, right) =>
        Number(left.untracked) - Number(right.untracked) || Buffer.compare(left.key, right.key)
    )
    .map((entry) => entry.record)
}

function v2StatusRecord(parts: readonly string[], path: string, orig?: string): StatusRecord {
  // v2 writes an unmodified side as '.', v1 as a space; records keep the v1 spelling.
  const xy = (parts[1] ?? '  ').replaceAll('.', ' ')
  return {
    x: xy[0] as string,
    y: xy[1] as string,
    path,
    ...(orig !== undefined ? { origPath: orig } : {}),
  }
}

/**
 * `git status --porcelain=v2 -z --branch`: the branch header (`# branch.oid`, `# branch.head`) and
 * every entry from ONE git run. Entries are returned in porcelain v1 order because v2 prints
 * unmerged entries after the renames, and a page cursor is an offset into this list. A rename's
 * original path is a separate NUL field, so it is never read as a header.
 */
export function parsePorcelainV2Z(stdout: string): {
  headRef?: string
  headSha?: string
  records: StatusRecord[]
} {
  const fields = stdout.split(NUL)
  const records: StatusRecord[] = []
  let headRef: string | undefined
  let headSha: string | undefined
  let hasUnmerged = false
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index] as string
    if (field.length === 0) continue
    if (field.startsWith('# ')) {
      if (field.startsWith('# branch.oid ')) {
        const oid = field.slice('# branch.oid '.length)
        headSha = oid === '(initial)' ? undefined : oid
      } else if (field.startsWith('# branch.head ')) {
        const head = field.slice('# branch.head '.length)
        headRef = head === '(detached)' ? undefined : head
      }
      continue
    }
    const kind = field[0]
    if (kind === '?') {
      records.push({ x: '?', y: '?', path: withoutTrailingSlash(field.slice(2)) })
      continue
    }
    // `1` ordinary, `2` renamed or copied, `u` unmerged. Ignored (`!`) entries are never requested.
    const count = kind === '1' ? 8 : kind === '2' ? 9 : kind === 'u' ? 10 : 0
    const split = count === 0 ? undefined : splitV2Fields(field, count)
    if (!split) continue
    if (kind === 'u') hasUnmerged = true
    const [parts, path] = split
    if (kind === '2') {
      const orig = fields[index + 1]
      index += 1
      records.push(v2StatusRecord(parts, path, orig))
    } else {
      records.push(v2StatusRecord(parts, path))
    }
  }
  return {
    ...(headRef !== undefined ? { headRef } : {}),
    ...(headSha !== undefined ? { headSha } : {}),
    // v2 is already in v1 order except that unmerged entries follow the renames.
    records: hasUnmerged ? inPorcelainV1Order(records) : records,
  }
}

/**
 * One page of porcelain v2 entries in porcelain v1 order. v2 prints entries in v1 order already
 * unless an unmerged entry exists, so the normal path scans NUL fields and materializes only the
 * requested page instead of every changed record and sort key. An unmerged entry (v2 moves those
 * after the renames) falls back to the full ordered parse.
 */
export function parsePorcelainV2ZPage(
  stdout: string,
  start: number,
  limit: number
): {
  headRef?: string
  headSha?: string
  records: StatusRecord[]
} {
  const page = scanPorcelainV2ZPage(stdout, start, limit)
  if (!page.hasUnmerged)
    return {
      ...(page.headRef !== undefined ? { headRef: page.headRef } : {}),
      ...(page.headSha !== undefined ? { headSha: page.headSha } : {}),
      records: page.records,
    }
  const parsed = parsePorcelainV2Z(stdout)
  return { ...parsed, records: parsed.records.slice(start, start + limit) }
}

function scanPorcelainV2ZPage(
  stdout: string,
  start: number,
  limit: number
): {
  headRef?: string
  headSha?: string
  hasUnmerged: boolean
  records: StatusRecord[]
} {
  const records: StatusRecord[] = []
  const pageEnd = start + limit
  const length = stdout.length
  let recordIndex = 0
  let headRef: string | undefined
  let headSha: string | undefined
  let hasUnmerged = false
  let position = 0
  while (position < length) {
    const nul = stdout.indexOf(NUL, position)
    const fieldEnd = nul === -1 ? length : nul
    const fieldLength = fieldEnd - position
    if (fieldLength > 0) {
      const first = stdout.charCodeAt(position)
      if (fieldLength >= 2 && first === 35 && stdout.charCodeAt(position + 1) === 32) {
        const field = stdout.slice(position, fieldEnd)
        if (field.startsWith('# branch.oid ')) {
          const oid = field.slice('# branch.oid '.length)
          headSha = oid === '(initial)' ? undefined : oid
        } else if (field.startsWith('# branch.head ')) {
          const head = field.slice('# branch.head '.length)
          headRef = head === '(detached)' ? undefined : head
        }
      } else if (first === 63) {
        if (recordIndex >= start && recordIndex < pageEnd)
          records.push({
            x: '?',
            y: '?',
            path: withoutTrailingSlash(stdout.slice(position, fieldEnd).slice(2)),
          })
        recordIndex += 1
      } else {
        const kind = stdout[position]
        // `1` ordinary, `2` renamed or copied, `u` unmerged.
        const count = kind === '1' ? 8 : kind === '2' ? 9 : kind === 'u' ? 10 : 0
        if (count > 0 && v2FieldCountReached(stdout, position, fieldEnd, count)) {
          if (kind === 'u') hasUnmerged = true
          let nextPosition = nul === -1 ? length : nul + 1
          let orig: string | undefined
          if (kind === '2' && nul !== -1) {
            const nextStart = nul + 1
            const nextNul = stdout.indexOf(NUL, nextStart)
            const nextEnd = nextNul === -1 ? length : nextNul
            if (recordIndex >= start && recordIndex < pageEnd)
              orig = stdout.slice(nextStart, nextEnd)
            nextPosition = nextNul === -1 ? length : nextNul + 1
          }
          if (recordIndex >= start && recordIndex < pageEnd) {
            const field = stdout.slice(position, fieldEnd)
            const split = splitV2Fields(field, count)
            if (split) records.push(v2StatusRecord(split[0], split[1], orig))
          }
          recordIndex += 1
          position = nextPosition
          continue
        }
      }
    }
    if (nul === -1) break
    position = nul + 1
  }
  return {
    ...(headRef !== undefined ? { headRef } : {}),
    ...(headSha !== undefined ? { headSha } : {}),
    hasUnmerged,
    records,
  }
}

/** Whether a porcelain v2 field has the `count` spaces `splitV2Fields` requires for a record. */
function v2FieldCountReached(
  stdout: string,
  start: number,
  fieldEnd: number,
  count: number
): boolean {
  let spaces = 0
  let at = start
  while (spaces < count) {
    const space = stdout.indexOf(' ', at)
    if (space === -1 || space >= fieldEnd) return false
    spaces += 1
    at = space + 1
  }
  return true
}

/** One `git status` observation: the raw porcelain listing and the metadata every page is cut from. */
type StatusObservation = Readonly<{
  listing: string
  folder: string
  indexSha: string
  observedAt: string
}>

export function parseBranchLine(branchLine: string | undefined): {
  headRef?: string
  detached: boolean
  unborn: boolean
} {
  if (!branchLine) return { detached: true, unborn: false }
  const body = branchLine.slice(3).trim()
  if (body.startsWith('No commits yet on ')) {
    return { headRef: body.slice('No commits yet on '.length), detached: false, unborn: true }
  }
  if (body === 'HEAD (no branch)') return { detached: true, unborn: false }
  const dotIndex = body.indexOf('...')
  const ref = dotIndex === -1 ? (body.split(' ')[0] ?? body) : body.slice(0, dotIndex)
  return { headRef: ref, detached: false, unborn: false }
}

// ─── Unified diff parsing ───────────────────────────────────────────────────

type DiffLine = { kind: 'context' | 'add' | 'delete'; text: string }

type RawHunk = {
  oldPath?: string
  newPath: string
  binary: boolean
  header: string
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: DiffLine[]
}

/** Renderer budget for one hunk's lines. */
const HUNK_LINE_BUDGET = 20_000

/** The escapes git writes for a control character in a quoted path, besides octal. */
const PATH_ESCAPES: Readonly<Record<string, string>> = {
  a: '\u0007',
  b: '\b',
  t: '\t',
  n: '\n',
  v: '\v',
  f: '\f',
  r: '\r',
}

/** The path of a `---` or `+++` line. `core.quotepath=off` still quotes a name that holds a double
 *  quote, a backslash or a control character. */
function headerPath(line: string): string | undefined {
  const raw = line.slice(4)
  const text = raw.startsWith('"')
    ? raw
        .slice(1, raw.lastIndexOf('"'))
        .replace(/\\([0-7]{3}|.)/g, (_match, code: string) =>
          code.length === 3
            ? String.fromCharCode(Number.parseInt(code, 8))
            : (PATH_ESCAPES[code] ?? code)
        )
    : raw.replace(/\t.*$/, '')
  if (text === '/dev/null') return undefined
  return text.replace(/^[ab]\//, '')
}

export function parseUnifiedDiff(stdout: string): RawHunk[] {
  const hunks: RawHunk[] = []
  const lines = stdout.split('\n')
  let current: RawHunk | undefined
  let oldPath: string | undefined
  let newPath: string | undefined
  let binary = false
  // Lines the open hunk still owes per its `@@` counts. Inside a hunk only the first character is
  // git's: a removed `-- note` reads `--- note` and an added `++ x` reads `+++ x`, never a header.
  // A blank context line has no character at all under `diff.suppressBlankEmpty`.
  let oldLeft = 0
  let newLeft = 0
  for (const line of lines) {
    if (current && (oldLeft > 0 || newLeft > 0)) {
      const kind =
        line[0] === '+'
          ? 'add'
          : line[0] === '-'
            ? 'delete'
            : line[0] === ' ' || line === ''
              ? 'context'
              : undefined
      // `\ No newline at end of file` belongs to the line above it.
      if (!kind) continue
      if (kind !== 'add') oldLeft -= 1
      if (kind !== 'delete') newLeft -= 1
      if (current.lines.length < HUNK_LINE_BUDGET) {
        current.lines.push({ kind, text: line.slice(1) })
      } else if (current.lines.length === HUNK_LINE_BUDGET) {
        // Renderer budget guard: absurd hunks truncate, they never hang the UI.
        current.lines.push({ kind: 'context', text: '… hunk truncated (line budget)' })
      }
      continue
    }
    if (line.startsWith('diff --git ')) {
      current = undefined
      oldPath = undefined
      newPath = undefined
      binary = false
      continue
    }
    if (line.startsWith('--- ')) {
      oldPath = headerPath(line)
      continue
    }
    if (line.startsWith('+++ ')) {
      newPath = headerPath(line)
      continue
    }
    if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) {
      binary = true
      continue
    }
    const hunk = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/)
    if (hunk) {
      current = {
        ...(oldPath !== undefined ? { oldPath } : {}),
        newPath: newPath ?? oldPath ?? '',
        binary,
        header: line,
        oldStart: Number(hunk[1]),
        oldLines: hunk[2] === undefined ? 1 : Number(hunk[2]),
        newStart: Number(hunk[3]),
        newLines: hunk[4] === undefined ? 1 : Number(hunk[4]),
        lines: [],
      }
      oldLeft = current.oldLines
      newLeft = current.newLines
      hunks.push(current)
    }
  }
  return hunks.filter((hunk) => hunk.newPath.length > 0)
}

// ─── Hunk staging patch construction (#399 residue) ─────────────────────────

/** One client-selected hunk, narrowed from the decoded `DiffHunk` DTO: the
 *  selection names the hunk, never the patch content. */
export type HunkSelection = {
  relativePath: string
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
}

type RawFileSection = {
  /** Verbatim header lines from `diff --git` through just before the first
   *  hunk (index, similarity, rename, `---`/`+++` lines). */
  header: string[]
  /** Verbatim hunk blocks: the `@@` line through just before the next hunk,
   *  the next file, or EOF (`\ No newline` markers stay attached). */
  hunks: Array<{
    headerLine: string
    body: string[]
    oldStart: number
    oldLines: number
    newStart: number
    newLines: number
  }>
  /** The path hunks were selected by: the new side, or the old side for
   *  deletions where git prints `+++ /dev/null`. */
  targetPath: string
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

function splitFileSections(diffText: string): RawFileSection[] {
  const sections: RawFileSection[] = []
  let current: RawFileSection | undefined
  let activeHunk: RawFileSection['hunks'][number] | undefined
  const lines = diffText.split('\n')
  // The split artifact after the final newline is not a diff line.
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      current = { header: [line], hunks: [], targetPath: '' }
      sections.push(current)
      activeHunk = undefined
      continue
    }
    if (!current) continue
    const hunk = line.match(HUNK_HEADER)
    if (hunk) {
      activeHunk = {
        headerLine: line,
        body: [],
        oldStart: Number(hunk[1]),
        oldLines: hunk[2] === undefined ? 1 : Number(hunk[2]),
        newStart: Number(hunk[3]),
        newLines: hunk[4] === undefined ? 1 : Number(hunk[4]),
      }
      current.hunks.push(activeHunk)
      continue
    }
    if (activeHunk) {
      // Everything below the header belongs to the open hunk, including
      // `\ No newline at end of file` markers.
      activeHunk.body.push(line)
      continue
    }
    current.header.push(line)
    if (line.startsWith('--- ')) {
      const old = headerPath(line)
      if (current.targetPath.length === 0 && old !== undefined) current.targetPath = old
    }
    if (line.startsWith('+++ ')) {
      const newSide = headerPath(line)
      if (newSide !== undefined) current.targetPath = newSide
    }
  }
  return sections
}

/** A renamed file's header without its rename: undoing one hunk must not undo the rename as well. */
function inPlace(header: readonly string[]): readonly string[] {
  if (!header.some((line) => line.startsWith('rename from '))) return header
  const target = header.find((line) => line.startsWith('+++ '))?.slice(4)
  if (target === undefined) return header
  const source = target.replace(/^("?)b\//, '$1a/')
  const name = (side: string) => side.replace(/\t$/, '')
  return [`diff --git ${name(source)} ${name(target)}`, `--- ${source}`, `+++ ${target}`]
}

/** Build the exact `git apply --cached` patch for the selected hunks by
 *  slicing git's own unified-diff output. Selections name hunks (path plus
 *  the `@@` header quadruple); the patch text is never taken from the client.
 *  A selection that does not locate exactly one hunk in the fresh diff means
 *  the caller's view has drifted and fails `stale_version`. */
export function buildHunkPatch(
  diffText: string,
  selections: readonly HunkSelection[],
  reverse = false
): string {
  const sections = splitFileSections(diffText)
  const out: string[] = []
  const remaining = new Set(selections.map((selection) => JSON.stringify(selection)))
  for (const section of sections) {
    const wanted: string[] = []
    // Lines the hunks left out before this one add. `git apply` looks for a hunk first where its
    // header says the result will be, and takes any place that matches: with the left-out lines
    // still counted, a hunk in repeated text would land on another copy of it.
    let leftOut = 0
    for (const hunk of section.hunks) {
      const selected = remaining.delete(
        JSON.stringify({
          relativePath: section.targetPath,
          oldStart: hunk.oldStart,
          oldLines: hunk.oldLines,
          newStart: hunk.newStart,
          newLines: hunk.newLines,
        })
      )
      if (!selected) {
        leftOut += hunk.newLines - hunk.oldLines
        continue
      }
      const oldStart = hunk.oldStart + (reverse ? leftOut : 0)
      const newStart = hunk.newStart - (reverse ? 0 : leftOut)
      wanted.push(
        hunk.headerLine.replace(
          HUNK_HEADER,
          `@@ -${oldStart},${hunk.oldLines} +${newStart},${hunk.newLines} @@`
        ),
        ...hunk.body
      )
    }
    if (wanted.length > 0)
      out.push(...(reverse ? inPlace(section.header) : section.header), ...wanted)
  }
  if (remaining.size > 0)
    throw devError(
      'stale_version',
      'a selected hunk no longer matches the current diff; re-open the diff and reselect'
    )
  return `${out.join('\n')}\n`
}

// ─── Registrar ──────────────────────────────────────────────────────────────

async function headOf(canonicalRoot: string): Promise<{
  headRef?: string
  headSha?: string
  unborn: boolean
}> {
  const symbolic = await runGit(['rev-parse', '--symbolic-full-name', 'HEAD'], {
    cwd: canonicalRoot,
  }).catch(() => ({ stdout: '', exitCode: 128, stderr: '' }))
  const head = await runGit(['rev-parse', 'HEAD'], { cwd: canonicalRoot }).catch(() => ({
    stdout: '',
    exitCode: 128,
    stderr: '',
  }))
  const headSha = head.exitCode === 0 ? head.stdout.trim() : undefined
  if (headSha === undefined) {
    const branch = await runGit(['symbolic-ref', '--short', 'HEAD'], {
      cwd: canonicalRoot,
    }).catch(() => ({ stdout: '', exitCode: 128, stderr: '' }))
    return {
      ...(branch.exitCode === 0 ? { headRef: branch.stdout.trim() } : {}),
      unborn: true,
    }
  }
  const ref = symbolic.exitCode === 0 ? symbolic.stdout.trim() : undefined
  return {
    ...(ref !== undefined && ref.startsWith('refs/heads/')
      ? { headRef: ref.slice('refs/heads/'.length) }
      : {}),
    ...(headSha !== undefined ? { headSha } : {}),
    unborn: false,
  }
}

type PlanEntry = {
  kind: 'discard' | 'restore' | 'hunkStaging'
  worktreeId: string
  paths: string[]
  checkpointId?: string
  /** Exact `git apply --cached` patch (one character per byte) built from git's own diff output
   *  at plan time (hunk staging only); carried verbatim to the commit. */
  patch?: string
  /** Hunk staging direction: forward stages into the index, reverse
   *  (`git apply --cached -R`) unstages a staged hunk back out of it. */
  reverse?: boolean
  /** The plan named a blocker, so it can be shown but not carried out. */
  blocked?: boolean
  boundGeneration: number
  boundIndexSha: string
  expiresAt: number
}

/** A planned plain `git push` of one branch to one remote: any host (GitHub, GitLab with nested
 *  groups, self-managed), with the device's own credentials or the workspace connection's. */
type PushPlanEntry = {
  worktreeId: string
  generation: number
  ref: string
  localSha: string
  remoteName: string
  remoteUrl: string
  remoteSha?: string
  digest: string
  expiresAt: number
}

/** A branch name as `git check-ref-format` allows it (`fix/#123`, `deps/@types/node`, `añadir`),
 *  and no refs/ prefix. What git forbids is also all of its revision and refspec syntax. */
function isBranchName(ref: string): boolean {
  return (
    ref.length > 0 &&
    ref.length <= 255 &&
    ref !== '@' &&
    !ref.startsWith('-') &&
    !ref.startsWith('refs/') &&
    // oxlint-disable-next-line no-control-regex -- git refuses control characters in a ref
    !/[\u0000-\u0020\u007f~^:?*[\\]|\.\.|@\{|\.$/.test(ref) &&
    ref.split('/').every((part) => part && !part.startsWith('.') && !part.endsWith('.lock'))
  )
}
const PUSH_SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/

export function registerGitRuntime(input: GitRegistrarInput): {
  commands: readonly DevOperation[]
  registeredCommands: number
  /** The constructed status-invalidation lane (undefined never: the lane is
   *  always composed — unwatchable platforms degrade inside it, typed). */
  statusWatchers: GitStatusWatcherView
} {
  const now = input.now ?? Date.now
  const plans = new ExpiringMap<PlanEntry>(now)
  const pushPlans = new ExpiringMap<PushPlanEntry>(now)

  // ── Watcher-driven status invalidation (M12 #399 residue) ─────────────────
  //
  // One bounded watcher per ready worktree, constructed on the dispatch path:
  // every git command already re-proves the live worktree record through
  // `requireWorktreeContext`, and that same proof reconciles the watcher map
  // — creation on first ready sighting, `refence` when the live generation
  // moved, stop-and-discard when the record disappears or stops being ready.
  // A watcher's lifetime is therefore exactly the worktree's live/generation
  // state, with no polling and no second lifecycle authority. The watchers
  // only invalidate. A status read shares a git run only while that run is
  // in flight (see `statusObservationOf`); nothing is kept once it completes.
  /** One worktree's single-flight state: the git run a status read may share. A movement the watcher
   *  reports, or a tree-moving mutation, forgets it, so no read joins a run that began before it. */
  type StatusFlight = { run?: Promise<StatusObservation> }
  type WatcherEntry = {
    watcher: WorktreeStatusWatcher
    watcherId: string
    generation: number
    canonicalRoot: string
    flight: StatusFlight
  }
  const watchers = new Map<string, WatcherEntry>()

  /** No git command names a removed worktree again, so its own dispatch cannot stop the watcher. */
  function pruneStatusWatchers(): void {
    for (const [worktreeId, entry] of watchers) {
      if (input.resolveWorktree(worktreeId)?.lifecycle === 'ready') continue
      watchers.delete(worktreeId)
      entry.watcher.stop()
    }
  }

  /** Reconcile the watcher map against the live worktree record. Runs on
   *  every git dispatch (inside `requireWorktreeContext`) BEFORE the command's
   *  own admission checks, so closed/re-fenced worktrees are pruned even when
   *  the command itself is refused. */
  function reconcileStatusWatcher(
    worktreeId: string,
    record: GitWorktreeContext | undefined
  ): void {
    const existing = watchers.get(worktreeId)
    if (!record || record.lifecycle !== 'ready') {
      if (existing) {
        watchers.delete(worktreeId)
        existing.watcher.stop()
      }
      return
    }
    if (existing) {
      if (existing.canonicalRoot === record.canonicalRoot) {
        if (existing.generation !== record.generation) {
          existing.generation = record.generation
          existing.watcher.refence(record.generation)
        }
        return
      }
      // The worktree was recreated at a new path: the old root's watcher is
      // dead state, not a refence target.
      watchers.delete(worktreeId)
      existing.watcher.stop()
    }
    pruneStatusWatchers()
    const flight: StatusFlight = {}
    const watcher = createWorktreeStatusWatcher({
      worktreeId,
      generation: record.generation,
      canonicalRoot: record.canonicalRoot,
      isIgnoredDirectory: (directory) => gitDirectoryIgnored(record.canonicalRoot, directory),
      // A movement the watcher reports (or a manual invalidation) stops later reads joining the run in flight.
      onTreeMoved: () => {
        flight.run = undefined
      },
      ...(input.onWatcherEvent ? { onChange: input.onWatcherEvent } : {}),
      ...(input.watcher?.openWatcher ? { openWatcher: input.watcher.openWatcher } : {}),
      ...(input.watcher?.schedule ? { schedule: input.watcher.schedule } : {}),
      now,
    })
    watcher.start()
    watchers.set(worktreeId, {
      watcher,
      watcherId: randomUUID(),
      generation: record.generation,
      canonicalRoot: record.canonicalRoot,
      flight,
    })
  }

  /** The mutation lane: a handler that just moved the tree invalidates the
   *  watcher cache directly instead of waiting out the watcher latency. */
  function invalidateStatusWatcher(worktreeId: string): void {
    watchers.get(worktreeId)?.watcher.invalidate()
  }

  const statusWatchers: GitStatusWatcherView = {
    snapshot: (worktreeId) => watchers.get(worktreeId)?.watcher.snapshot(),
    invalidate: invalidateStatusWatcher,
    prune: pruneStatusWatchers,
    stopAll: () => {
      for (const [worktreeId, entry] of watchers) {
        watchers.delete(worktreeId)
        entry.watcher.stop()
      }
    },
  }

  /** Scope admission, then resolution of a live, ready worktree context at
   *  the pinned generation. The live-record resolution is also the watcher
   *  map's reconcile point: created on first ready sighting, refenced on a
   *  generation move, stopped and discarded when the record disappears or
   *  stops being ready — even when this command itself is then refused. */
  function requireWorktreeContext(
    command: DevCommand,
    worktreeId: string,
    generation: number
  ): { canonicalRoot: string; rootIdentity: FileIdentityValue } {
    if (
      command.scope.accountId !== input.scope.accountId ||
      command.scope.workspaceId !== input.scope.workspaceId ||
      command.scope.runtimeNodeId !== input.scope.runtimeNodeId
    )
      throw devError('unauthorized', 'git scope is not authorized on this runtime node')
    const record = input.resolveWorktree(worktreeId)
    reconcileStatusWatcher(worktreeId, record)
    if (!record)
      throw devError('not_found', 'no worktree context exists for this operation on this node')
    if (generation !== record.generation)
      throw devError('stale_generation', 'resource generation does not match the worktree record')
    if (record.lifecycle !== 'ready')
      throw devError('invalid_state', 'git operations require a ready worktree')
    // The Files tree follows any folder; everything else here needs a repository.
    if (
      command.operation !== 'dev.git.watch' &&
      gitRootOf(record.canonicalRoot) === undefined &&
      existsSync(record.canonicalRoot)
    )
      throw devError('not_git_repo', 'This folder has no Git repository.')
    return { canonicalRoot: record.canonicalRoot, rootIdentity: record.rootIdentity }
  }

  /** Gate re-check shared by every body-addressed operation: scope, resource
   *  binding, live generation, ready lifecycle. */
  function requireLiveWorktree(command: DevCommand): {
    worktreeId: string
    canonicalRoot: string
    rootIdentity: FileIdentityValue
  } {
    const body = command.body as { worktreeId?: unknown }
    const worktreeId = typeof body.worktreeId === 'string' ? body.worktreeId : ''
    const resource = command.resource
    if (resource === undefined)
      throw devError('identity_mismatch', 'git operations require a worktree resource')
    if (resource.kind !== 'worktree')
      throw devError('identity_mismatch', 'resource kind must be worktree')
    if (resource.id !== worktreeId)
      throw devError('identity_mismatch', 'resource id does not match the request body')
    const context = requireWorktreeContext(command, worktreeId, resource.generation)
    return { worktreeId, ...context }
  }

  /** Pathspec re-proof: every path must pin the live worktree root and obey
   *  the canonical grammar; returns the relative strings for argv use. */
  function pathspecsOf(
    worktreeId: string,
    paths: unknown,
    rootIdentity: FileIdentityValue
  ): string[] {
    if (!Array.isArray(paths) || paths.length === 0)
      throw devError('identity_mismatch', 'paths must be a non-empty WorkspacePath array')
    if (paths.length > PATHSPEC_MAX) throw devError('limit_exceeded', 'too many pathspecs')
    return paths.map((path) => {
      const candidate = path as
        | { worktreeId?: unknown; rootIdentity?: unknown; relativePath?: unknown }
        | undefined
      if (
        !candidate ||
        typeof candidate !== 'object' ||
        typeof candidate.relativePath !== 'string' ||
        candidate.relativePath.length === 0 ||
        candidate.worktreeId !== worktreeId
      )
        throw devError('identity_mismatch', 'pathspec is not bound to this worktree')
      const pinned = candidate.rootIdentity as FileIdentityValue | undefined
      if (!pinMatches(pinned, rootIdentity))
        throw devError('unauthorized_root', 'pathspec root identity does not match this worktree')
      return safeGitPathspec(candidate.relativePath)
    })
  }

  /** Git pathspecs and revisions are argv values, but Git still interprets
   *  pathspec magic and leading-dash revisions. Keep the provider's canonical
   *  relative-path/ref grammar stricter than Git's parser. */
  function safeGitPathspec(value: string): string {
    if (
      value !== '.' &&
      (value.includes('\0') ||
        value.includes('\\') ||
        value.startsWith('/') ||
        value.split('/').some((part) => part.length === 0 || part === '.' || part === '..'))
    )
      throw devError('invalid_state', 'git pathspec must be a normalized worktree-relative path')
    return value
  }

  function safeGitRef(value: string): string {
    if (
      value.length === 0 ||
      value.length > 512 ||
      value.startsWith('-') ||
      value.startsWith('/') ||
      value.endsWith('/') ||
      value.endsWith('.') ||
      /[\s\0]/.test(value) ||
      value.includes('..') ||
      value.includes('@{') ||
      value.includes('//')
    )
      throw devError('invalid_state', 'git ref is not safe')
    return value
  }

  function safeGitRemote(value: string): string {
    if (
      value.length === 0 ||
      value.length > 256 ||
      value.startsWith('-') ||
      value.startsWith('/') ||
      value.endsWith('/') ||
      /[\s\0]/.test(value) ||
      value.includes('..') ||
      value.includes('@{') ||
      value.includes('//')
    )
      throw devError('invalid_state', 'git remote name is not safe')
    return value
  }

  function safeGitRefspec(value: string): string {
    if (value.length === 0 || value.length > 512 || value.startsWith('-') || /[\s\0]/.test(value))
      throw devError('invalid_state', 'git refspec is not safe')
    return value
  }

  /** Deterministic staged-state fingerprint for compare-and-swap commits:
   *  the sha256 of `git ls-files --stage -z` (locks nothing, represents
   *  conflicts through their stage entries). */
  async function indexShaOf(
    canonicalRoot: string,
    env?: Readonly<Record<string, string>>
  ): Promise<string> {
    const listing = await runGitChecked([...PATHSAFE_CONFIG, 'ls-files', '--stage', '-z'], {
      cwd: canonicalRoot,
      maxOutputBytes: REPO_LISTING_BUDGET,
      ...(env ? { env } : {}),
    })
    return sha256Text(listing.stdout)
  }

  /** One observation of the worktree's status: branch, HEAD and every entry from a single
   *  `git status --porcelain=v2 --branch`, with the index fingerprint run beside it. The listing is
   *  parsed per requested page so one page read does not materialize every changed record. */
  async function observeStatus(canonicalRoot: string): Promise<StatusObservation> {
    const folder = folderInRepository(canonicalRoot) ?? ''
    const [listing, indexSha] = await Promise.all([
      runGitChecked(
        [
          ...PATHSAFE_CONFIG,
          'status',
          '--porcelain=v2',
          '-z',
          '--branch',
          '--untracked-files=all',
          ...(folder === '' ? [] : ['--', '.']),
        ],
        { cwd: canonicalRoot, maxOutputBytes: REPO_LISTING_BUDGET }
      ),
      indexShaOf(canonicalRoot),
    ])
    return {
      listing: listing.stdout,
      folder,
      indexSha,
      observedAt: new Date(now()).toISOString(),
    }
  }

  function statusPageOf(
    observation: StatusObservation,
    start: number,
    limit: number
  ): { headRef?: string; headSha?: string; records: readonly StatusRecord[] } {
    if (observation.folder === '') return parsePorcelainV2ZPage(observation.listing, start, limit)
    const parsed = parsePorcelainV2Z(observation.listing)
    return {
      ...(parsed.headRef !== undefined ? { headRef: parsed.headRef } : {}),
      ...(parsed.headSha !== undefined ? { headSha: parsed.headSha } : {}),
      records: withinFolder(parsed.records, observation.folder).slice(start, start + limit),
    }
  }

  function statusRecordsOf(observation: StatusObservation): readonly StatusRecord[] {
    const parsed = parsePorcelainV2Z(observation.listing)
    return observation.folder === ''
      ? parsed.records
      : withinFolder(parsed.records, observation.folder)
  }

  /** The observation a status read is served from: the git run already in flight for this worktree,
   *  if no movement has been reported since it began (single-flight); otherwise a new run. The run is
   *  forgotten as it settles, so a read after it completes always starts a new one. */
  function statusObservationOf(
    worktreeId: string,
    canonicalRoot: string
  ): Promise<StatusObservation> {
    const entry = watchers.get(worktreeId)
    if (!entry) return observeStatus(canonicalRoot)
    const flight = entry.flight
    if (flight.run !== undefined) return flight.run
    const run: Promise<StatusObservation> = observeStatus(canonicalRoot).finally(() => {
      if (flight.run === run) flight.run = undefined
    })
    flight.run = run
    return run
  }

  async function statusFromPorcelain(
    worktreeId: string,
    canonicalRoot: string,
    rootIdentity: FileIdentityValue,
    limit: number,
    cursor: unknown
  ): Promise<GitStatus> {
    const observation = await statusObservationOf(worktreeId, canonicalRoot)
    const start = cursor !== undefined ? offsetOf(cursor) : 0
    const page = statusPageOf(observation, start, limit)
    const entries = page.records.map((record) => ({
      path: workspacePath(worktreeId, rootIdentity, record.path),
      staged: record.x === ' ' ? '.' : record.x,
      unstaged: record.y === ' ' ? '.' : record.y,
      untracked: record.x === '?',
    }))
    return {
      worktreeId,
      ...(page.headRef !== undefined ? { headRef: page.headRef } : {}),
      ...(page.headSha !== undefined ? { headSha: page.headSha } : {}),
      indexSha: observation.indexSha,
      entries,
      observedAt: observation.observedAt,
    } satisfies GitStatus
  }

  async function diffArgs(
    mode: 'worktree' | 'staged' | 'commit',
    ref: string | undefined
  ): Promise<string[]> {
    // For a conflicted file git prints a combined diff, which has no two-sided hunks to read. `--ours`
    // compares this branch's version with the file instead; no other file's diff changes.
    if (mode === 'worktree') return [...PATHSAFE_CONFIG, 'diff', RELATIVE, '--ours', ...DIFF_FORMAT]
    if (mode === 'staged') return [...PATHSAFE_CONFIG, 'diff', RELATIVE, '--cached', ...DIFF_FORMAT]
    if (ref === undefined || ref.length === 0)
      throw devError('invalid_state', 'commit diff requires a ref')
    // A merge is compared with its first parent: what it brought into the branch.
    return [
      ...PATHSAFE_CONFIG,
      'diff-tree',
      RELATIVE,
      ...DIFF_FORMAT,
      '-p',
      '--root',
      '--diff-merges=first-parent',
      safeGitRef(ref),
    ]
  }

  /** The path a staged file was renamed from, when git pairs the two. */
  async function stagedRenameOf(canonicalRoot: string, spec: string): Promise<string | undefined> {
    const added = await runGitChecked(
      [
        LITERAL_PATHS,
        'diff',
        RELATIVE,
        '--cached',
        '--no-renames',
        '--name-only',
        '--diff-filter=A',
        '-z',
        '--',
        spec,
      ],
      { cwd: canonicalRoot }
    )
    if (added.stdout !== `${spec}${NUL}`) return undefined
    // `R<score>` NUL old NUL new NUL
    const renames = (
      await runGitChecked(
        ['diff', RELATIVE, '--cached', '-M', '--name-status', '--diff-filter=R', '-z'],
        { cwd: canonicalRoot, maxOutputBytes: REPO_LISTING_BUDGET }
      )
    ).stdout.split(NUL)
    for (let at = 0; at + 2 < renames.length; at += 3)
      if (renames[at + 2] === spec) return renames[at + 1]
    return undefined
  }

  /** A new file as all added lines: `git diff` says nothing of a file the index does not hold. */
  async function untrackedDiff(canonicalRoot: string, spec: string): Promise<string> {
    const listed = await runGit(
      [LITERAL_PATHS, 'ls-files', '--others', '--exclude-standard', '-z', '--', spec],
      { cwd: canonicalRoot }
    )
    // A folder (a repository nested here) lists as `name/`, never as the path itself.
    if (listed.exitCode !== 0 || listed.stdout !== `${spec}${NUL}`) return ''
    const result = await runGit(
      [...PATHSAFE_CONFIG, 'diff', '--no-index', ...DIFF_FORMAT, '--', '/dev/null', spec],
      { cwd: canonicalRoot, maxOutputBytes: DIFF_OUTPUT_BUDGET }
    )
    // `--no-index` exits 1 when the files differ.
    if (result.exitCode > 1)
      throw devError('invalid_state', redactCredentials(result.stderr.trim().slice(0, 512)))
    return result.stdout
  }

  const handlers: Partial<Record<DevOperation, (command: DevCommand) => unknown>> = {
    'dev.git.status': (command) => {
      const body = devOperationDecoders['dev.git.status'].request(command.body)
      const { worktreeId, canonicalRoot, rootIdentity } = requireLiveWorktree(command)
      const limit = Math.min(Number(body.limit ?? STATUS_PAGE_MAX), STATUS_PAGE_MAX)
      // A degraded watcher (no native events) checks its fingerprint on reads, at most once a minute.
      watchers.get(worktreeId)?.watcher.check()
      return statusFromPorcelain(worktreeId, canonicalRoot, rootIdentity, limit, body.cursor)
    },

    'dev.git.watch': (command) => {
      const { worktreeId } = requireLiveWorktree(command)
      const entry = watchers.get(worktreeId)
      if (!entry) throw devError('unavailable', 'The worktree watcher is unavailable.')
      entry.watcher.check()
      return { ...entry.watcher.snapshot(), watcherId: entry.watcherId }
    },

    'dev.git.history': async (command) => {
      const body = devOperationDecoders['dev.git.history'].request(command.body)
      const { canonicalRoot } = requireLiveWorktree(command)
      const limit = Math.min(Number(body.limit ?? HISTORY_PAGE_MAX), HISTORY_PAGE_MAX)
      const skip = body.cursor !== undefined ? offsetOf(body.cursor) : 0
      // NUL ends every field (`-z` ends the last): a subject or body can never hold one.
      const format = ['%H', '%P', '%an', '%aI', '%s', '%b']
      const args = [
        ...PATHSAFE_CONFIG,
        ...PLAIN_LOG_CONFIG,
        'log',
        '-z',
        `--max-count=${limit + 1}`,
        `--skip=${skip}`,
        `--format=${format.join('%x00')}`,
        ...(body.ref !== undefined ? [safeGitRef(String(body.ref))] : []),
        ...(folderInRepository(canonicalRoot) === '' ? [] : ['--', '.']),
      ]
      const result = await runGit(args, {
        cwd: canonicalRoot,
        maxOutputBytes: 16 * 1024 * 1024,
      })
      // A repository without a commit has an empty history; that is no failure.
      const empty =
        result.exitCode !== 0 && body.ref === undefined && (await headOf(canonicalRoot)).unborn
      if (result.exitCode !== 0 && !empty)
        throw devError('base_not_found', redactCredentials(result.stderr.trim().slice(0, 512)))
      const values = result.stdout.split(NUL)
      const records: string[][] = []
      for (let at = 0; at + format.length <= values.length; at += format.length)
        records.push(values.slice(at, at + format.length))
      const hasMore = records.length > limit
      const commits: GitCommit[] = records.slice(0, limit).map((fields) => {
        const parents = (fields[1] ?? '').length > 0 ? (fields[1] as string).split(' ') : []
        return {
          sha: (fields[0] as string) ?? '',
          parents,
          authorName: (fields[2] as string) ?? '',
          authoredAt: (fields[3] as string) ?? '',
          subject: (fields[4] as string) ?? '',
          ...((fields[5] ?? '').length > 0 ? { body: fields[5]?.trim() } : {}),
        }
      })
      const nextCursor = hasMore ? cursorOf(skip + limit) : undefined
      const page: DevRuntimePage<GitCommit> = {
        items: commits,
        ...(nextCursor !== undefined ? { nextCursor } : {}),
        observedAt: new Date(now()).toISOString(),
      }
      return page
    },

    'dev.git.diff': async (command) => {
      const body = devOperationDecoders['dev.git.diff'].request(command.body)
      const { worktreeId, canonicalRoot, rootIdentity } = requireLiveWorktree(command)
      const limit = Math.min(Number(body.limit ?? DIFF_PAGE_MAX), DIFF_PAGE_MAX)
      const start = body.cursor !== undefined ? offsetOf(body.cursor) : 0
      const args = await diffArgs(
        body.mode as 'worktree' | 'staged' | 'commit',
        body.ref !== undefined ? String(body.ref) : undefined
      )
      if (body.path !== undefined) {
        const spec = workspaceRelativeSpec(worktreeId, body.path, rootIdentity)
        args.unshift(LITERAL_PATHS)
        // Asked for the new name alone, git can't pair a staged rename and calls every line new.
        const from = body.mode === 'staged' ? await stagedRenameOf(canonicalRoot, spec) : undefined
        args.push(...(from === undefined ? [] : ['-M']), '--', spec)
        if (from !== undefined) args.push(from)
      }
      const result = await runGit(args, {
        cwd: canonicalRoot,
        maxOutputBytes: DIFF_OUTPUT_BUDGET,
      }).catch((error: unknown) => {
        if ((error as { code?: unknown }).code === 'limit_exceeded')
          throw devError('limit_exceeded', 'This diff is too large to show.')
        throw error
      })
      if (result.exitCode !== 0)
        throw devError('invalid_state', redactCredentials(result.stderr.trim().slice(0, 512)))
      const text =
        result.stdout === '' && body.mode === 'worktree' && body.path !== undefined
          ? await untrackedDiff(
              canonicalRoot,
              workspaceRelativeSpec(worktreeId, body.path, rootIdentity)
            )
          : result.stdout
      const hunks = parseUnifiedDiff(text)
      const slice = hunks.slice(start, start + limit).map((hunk): DiffHunk => {
        const path = workspacePath(worktreeId, rootIdentity, hunk.newPath)
        return {
          path,
          ...(hunk.oldPath !== undefined && hunk.oldPath !== hunk.newPath
            ? { oldPath: workspacePath(worktreeId, rootIdentity, hunk.oldPath) }
            : {}),
          oldStart: hunk.oldStart,
          oldLines: hunk.oldLines,
          newStart: hunk.newStart,
          newLines: hunk.newLines,
          lines: hunk.lines,
        }
      })
      const nextCursor = start + limit < hunks.length ? cursorOf(start + limit) : undefined
      const page: DevRuntimePage<DiffHunk> = {
        items: slice,
        ...(nextCursor !== undefined ? { nextCursor } : {}),
        observedAt: new Date(now()).toISOString(),
      }
      return page
    },

    'dev.git.stage': async (command) => {
      const body = devOperationDecoders['dev.git.stage'].request(command.body)
      const { worktreeId, canonicalRoot, rootIdentity } = requireLiveWorktree(command)
      const specs = pathspecsOf(worktreeId, body.paths, rootIdentity)
      if (specs.includes('.')) {
        // Everything at once never says that a conflict is resolved: a conflicted file, markers and
        // all, is staged only by its own name.
        const unmerged = await runGitChecked(
          ['diff', '--name-only', RELATIVE, '--diff-filter=U', '-z'],
          { cwd: canonicalRoot, maxOutputBytes: REPO_LISTING_BUDGET }
        )
        const conflicts = new Set(unmerged.stdout.split(NUL).filter((path) => path.length > 0))
        if (conflicts.size === 0) {
          await runGitChecked(['add', '-A', '--', '.'], { cwd: canonicalRoot })
        } else {
          // Newer gits stage a conflicted file even when a pathspec excludes it, so the other changed
          // files are named instead.
          const listed = await Promise.all(
            [
              ['diff', '--name-only', RELATIVE, '--no-renames', '-z'],
              ['ls-files', '--others', '--exclude-standard', '-z'],
            ].map((args) =>
              runGitChecked(args, { cwd: canonicalRoot, maxOutputBytes: REPO_LISTING_BUDGET })
            )
          )
          const others = new Set(listed.flatMap(({ stdout }) => stdout.split(NUL)))
          others.delete('')
          for (const path of conflicts) others.delete(path)
          if (others.size > 0)
            await runGitChecked(
              [LITERAL_PATHS, 'add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'],
              { cwd: canonicalRoot, stdin: Buffer.from([...others].join(NUL)) }
            )
        }
      } else {
        await runGitChecked([LITERAL_PATHS, 'add', '-A', '--', ...specs], { cwd: canonicalRoot })
      }
      invalidateStatusWatcher(worktreeId)
      return statusFromPorcelain(
        worktreeId,
        canonicalRoot,
        rootIdentity,
        Number(body.statusLimit ?? STATUS_PAGE_MAX),
        undefined
      )
    },

    'dev.git.unstage': async (command) => {
      const body = devOperationDecoders['dev.git.unstage'].request(command.body)
      const { worktreeId, canonicalRoot, rootIdentity } = requireLiveWorktree(command)
      const specs = pathspecsOf(worktreeId, body.paths, rootIdentity)
      // A staged rename is one row named by its new path. Unstaging that path alone would leave the
      // old one staged as deleted, and the next commit would carry the deletion.
      const named = new Set(specs)
      for (const record of statusRecordsOf(await observeStatus(canonicalRoot)))
        if (record.x === 'R' && record.origPath !== undefined && named.has(record.path))
          specs.push(record.origPath)
      const reset = await runGit([LITERAL_PATHS, 'reset', '-q', 'HEAD', '--', ...specs], {
        cwd: canonicalRoot,
      })
      if (reset.exitCode !== 0) {
        // Unborn HEAD: `git reset HEAD` fails; `git rm --cached` unstages. With a commit there, `rm`
        // would stage the file's deletion, so a reset that failed (a busy index) is only reported.
        const removed = (await headOf(canonicalRoot)).unborn
          ? await runGit([LITERAL_PATHS, 'rm', '--cached', '-q', '--', ...specs], {
              cwd: canonicalRoot,
            })
          : undefined
        if (removed?.exitCode !== 0)
          throw devError('invalid_state', redactCredentials(reset.stderr.trim().slice(0, 512)))
      }
      invalidateStatusWatcher(worktreeId)
      return statusFromPorcelain(
        worktreeId,
        canonicalRoot,
        rootIdentity,
        Number(body.statusLimit ?? STATUS_PAGE_MAX),
        undefined
      )
    },

    'dev.git.hunkStagingPlan': async (command) => {
      const body = devOperationDecoders['dev.git.hunkStagingPlan'].request(command.body)
      const { worktreeId, canonicalRoot, rootIdentity, ...gate } =
        requireLiveWorktreeExtended(command)
      const direction = body.direction === 'unstage' ? 'unstage' : 'stage'
      if (!Array.isArray(body.hunks) || body.hunks.length === 0)
        throw devError('invalid_state', 'hunk staging requires at least one hunk')
      if (body.hunks.length > HUNK_PLAN_MAX)
        throw devError('limit_exceeded', 'too many hunks in one staging plan')
      const selections = body.hunks.map((hunk) => hunkSelectionOf(worktreeId, hunk, rootIdentity))
      // The person picked these hunks in a diff of the file alone, where git cannot pair a rename:
      // read the same diff, or no hunk of a renamed file matches. A hunk that names its old path
      // came from a diff of the whole tree, which pairs them.
      const oldPaths = (body.hunks as readonly { oldPath?: unknown }[]).flatMap((hunk) =>
        hunk.oldPath === undefined
          ? []
          : [workspaceRelativeSpec(worktreeId, hunk.oldPath, rootIdentity)]
      )
      // The plan is built from a FRESH authoritative diff over the exact
      // pre-image `git apply --cached` will see: forward staging diffs the
      // index against the worktree, unstaging diffs HEAD against the index.
      // Client hunks only name selections; patch text is always git's own.
      const fresh = await runGit(
        [
          LITERAL_PATHS,
          ...PATHSAFE_CONFIG,
          'diff',
          RELATIVE,
          ...(direction === 'unstage' ? ['--cached'] : []),
          ...DIFF_FORMAT,
          oldPaths.length > 0 ? '-M' : '--no-renames',
          '--',
          ...new Set([...selections.map((selection) => selection.relativePath), ...oldPaths]),
        ],
        // The patch must carry the file's own bytes, whatever its encoding.
        { cwd: canonicalRoot, maxOutputBytes: DIFF_OUTPUT_BUDGET, stdout: 'bytes' }
      )
      if (fresh.exitCode !== 0)
        throw devError('invalid_state', redactCredentials(fresh.stderr.trim().slice(0, 512)))
      const patch = buildHunkPatch(
        fresh.stdout,
        selections.map((selection) => ({
          ...selection,
          relativePath: Buffer.from(selection.relativePath, 'utf8').toString('latin1'),
        })),
        direction === 'unstage'
      )
      if (patch.length > HUNK_PATCH_BUDGET)
        throw devError('limit_exceeded', 'the constructed hunk patch exceeds its budget')
      const head = await headOf(canonicalRoot)
      const indexSha = await indexShaOf(canonicalRoot)
      const planId = randomUUID()
      const digest = sha256Text(
        JSON.stringify({
          kind: 'hunkStaging',
          worktreeId,
          generation: gate.generation,
          indexSha,
          headSha: head.headSha ?? null,
          direction,
          patch,
        })
      )
      plans.set(planId, {
        kind: 'hunkStaging',
        worktreeId,
        paths: [...new Set(selections.map((selection) => selection.relativePath))],
        patch,
        reverse: direction === 'unstage',
        boundGeneration: gate.generation,
        boundIndexSha: indexSha,
        expiresAt: now() + PLAN_TTL_MS,
      })
      return {
        id: planId,
        operation: 'dev.git.hunkStagingCommit' as DevOperation,
        scope: input.scope,
        resource: { kind: 'worktree', id: worktreeId, generation: gate.generation },
        factVersions: {
          indexSha,
          direction,
          hunkCount: String(selections.length),
          ...(head.headSha !== undefined ? { headSha: head.headSha } : {}),
        },
        steps: [
          { id: 'apply-hunks', kind: 'git_apply_cached', targetId: worktreeId, dependsOn: [] },
        ],
        blockers: [],
        requiredApprovalIds: [],
        digest,
        expiresAt: new Date(now() + PLAN_TTL_MS).toISOString(),
      } satisfies MutationPlan
    },

    'dev.git.hunkStagingCommit': async (command) => {
      const body = devOperationDecoders['dev.git.hunkStagingCommit'].request(command.body)
      // Paired commit: the body names the plan, so the envelope resource is
      // validated against the plan's bound target before anything runs.
      const entry = livePlan(plans, String(body.planId), 'dev.git.hunkStagingCommit')
      if (entry.kind !== 'hunkStaging' || entry.patch === undefined)
        throw devError('plan_stale', 'the plan is not a hunk staging patch')
      const resource = command.resource
      if (
        resource === undefined ||
        resource.kind !== 'worktree' ||
        resource.id !== entry.worktreeId
      )
        throw devError('identity_mismatch', 'the plan is bound to another worktree resource')
      const { canonicalRoot, rootIdentity } = requireWorktreeContext(
        command,
        entry.worktreeId,
        resource.generation
      )
      if (entry.boundGeneration !== resource.generation)
        throw devError('stale_generation', 'the plan is bound to another worktree generation')
      const liveIndexSha = await indexShaOf(canonicalRoot)
      if (liveIndexSha !== entry.boundIndexSha)
        throw devError('stale_version', 'the index moved on since the hunk staging plan was made')
      // Offline, fixed-argv application of the plan's exact patch; the patch
      // arrives on stdin. Forward stages the hunks into the index, reverse
      // unstages them back out.
      const folder = folderInRepository(canonicalRoot) ?? ''
      const applied = await runGit(
        [
          'apply',
          '--cached',
          ...(entry.reverse === true ? ['--reverse'] : []),
          '--whitespace=nowarn',
          // The patch names files from the worktree's root, `git apply` from the repository's.
          ...(folder === '' ? [] : [`--directory=${folder}`]),
        ],
        { cwd: canonicalRoot, stdin: Buffer.from(entry.patch, 'latin1') }
      )
      if (applied.exitCode !== 0)
        throw devError('invalid_state', redactCredentials(applied.stderr.trim().slice(0, 512)))
      plans.delete(String(body.planId))
      invalidateStatusWatcher(entry.worktreeId)
      return statusFromPorcelain(
        entry.worktreeId,
        canonicalRoot,
        rootIdentity,
        STATUS_PAGE_MAX,
        undefined
      )
    },

    // Checkpoint refs live under a worktree's own namespace and nothing ever
    // removed them, so an abandoned worktree accumulated them forever. The
    // prune is explicit and bounded: it keeps the newest `keep` snapshots and
    // reports what it dropped, and it never touches the branch or the index.
    'dev.git.checkpointPrune': async (command) => {
      const body = devOperationDecoders['dev.git.checkpointPrune'].request(command.body)
      const { worktreeId, canonicalRoot } = requireLiveWorktree(command)
      const keep = Number(body.keep)
      const listed = await runGit(
        [
          'for-each-ref',
          '--sort=-committerdate',
          '--format=%(refname)',
          `${CHECKPOINT_REF_PREFIX}${worktreeId}/`,
        ],
        { cwd: canonicalRoot }
      )
      if (listed.exitCode !== 0)
        throw devError('invalid_state', redactCredentials(listed.stderr.trim().slice(0, 512)))
      const refs = listed.stdout
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
      const kept = refs.slice(0, keep)
      const pruned = refs.slice(keep)
      for (const ref of pruned) {
        const deleted = await runGit(['update-ref', '-d', ref], { cwd: canonicalRoot })
        if (deleted.exitCode !== 0)
          throw devError('invalid_state', redactCredentials(deleted.stderr.trim().slice(0, 512)))
      }
      return {
        worktreeId,
        kept: kept.map(checkpointIdOfRef),
        pruned: pruned.map(checkpointIdOfRef),
      }
    },

    'dev.git.commit': async (command) => {
      const body = devOperationDecoders['dev.git.commit'].request(command.body)
      const { worktreeId, canonicalRoot, rootIdentity } = requireLiveWorktree(command)
      const folder = folderInRepository(canonicalRoot) ?? ''
      if (folder === '' || (await headOf(canonicalRoot)).headRef === GITBUTLER_WORKSPACE)
        input.gitButlerGuard?.('commit', canonicalRoot)
      const message = String(body.message)
      if (message.length === 0 || message.length > COMMIT_MESSAGE_MAX)
        throw devError('invalid_state', 'commit message must be 1..10000 characters')

      if (!sameIdentity(directoryIdentity(canonicalRoot).identity, rootIdentity))
        throw devError('unauthorized_root', 'The checkout root changed. Reopen the worktree.')
      const reportedIndex = (
        await runGitChecked(['rev-parse', '--git-path', 'index'], {
          cwd: canonicalRoot,
        })
      ).stdout.replace(/\r?\n$/, '')
      if (basename(reportedIndex) !== 'index')
        throw devError('invalid_state', 'Git could not locate the checkout index.')
      const indexPath = resolve(canonicalRoot, reportedIndex)
      const lockPath = `${indexPath}.lock`
      let locked = false
      let tempDir: string | undefined
      let receipt: string
      try {
        const handle = await open(lockPath, 'wx', 0o600).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'EEXIST')
            throw devError('invalid_state', 'The Git index is busy. Refresh and retry.', true)
          throw error
        })
        locked = true
        await handle.close()
        // Hold Git's own lock while normal git commit works on a private copy. Concurrent Git
        // writers cannot replace the staged entries, and commit hooks still run against the copy.
        tempDir = await mkdtemp(join(dirname(indexPath), '.adea-commit-'))
        const tempIndex = join(tempDir, 'index')
        const index = await lstat(indexPath).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return undefined
          throw error
        })
        if (index && !index.isFile())
          throw devError('invalid_state', 'The Git index must be a regular file.')
        if (index) await copyFile(indexPath, tempIndex)
        const env = { GIT_INDEX_FILE: tempIndex }
        if ((await indexShaOf(canonicalRoot, env)) !== body.expectedIndexSha)
          throw devError(
            'stale_version',
            'The index changed. Refresh the staged files before committing.'
          )
        if (body.expectedHeadSha !== undefined || body.expectedHeadRef !== undefined) {
          const head = await headOf(canonicalRoot)
          if (
            (body.expectedHeadSha !== undefined &&
              (head.headSha ?? 'unborn') !== body.expectedHeadSha) ||
            (body.expectedHeadRef !== undefined && (head.headRef ?? '') !== body.expectedHeadRef)
          )
            throw devError(
              'stale_version',
              'The checkout branch changed. Refresh before committing.'
            )
        }
        if (folder !== '') {
          // Git commits all that is staged, also what the person can't see from this folder.
          const staged = await runGitChecked(
            ['diff', '--cached', '--no-relative', '--no-renames', '--name-only', '-z'],
            { cwd: canonicalRoot, env, maxOutputBytes: REPO_LISTING_BUDGET }
          )
          const outside = staged.stdout
            .split(NUL)
            .find((path) => path !== '' && !path.startsWith(folder))
          if (outside !== undefined)
            throw devError(
              'invalid_state',
              `${outside} is staged too, outside this project's folder. Commit or unstage it in the repository first.`
            )
        }
        requireLiveWorktree(command)
        if (!sameIdentity(directoryIdentity(canonicalRoot).identity, rootIdentity))
          throw devError('unauthorized_root', 'The checkout root changed. Reopen the worktree.')

        const args = ['commit', '-q', '-m', message]
        if (body.sign === true) args.push('-S')
        const committed = await runGit(args, {
          cwd: canonicalRoot,
          env,
          timeoutMs: GIT_HOOKED_TIMEOUT_MS,
        })
        if (/because you have unmerged files/.test(committed.stderr))
          throw devError(
            'invalid_state',
            'Some files still have conflicts. Resolve them, stage each one, then commit.'
          )
        if (committed.exitCode !== 0)
          throw devError(
            'invalid_state',
            // `nothing to commit` goes to stdout; an empty message would show the person nothing.
            redactCredentials((committed.stderr.trim() || committed.stdout.trim()).slice(0, 512)) ||
              'Git did not make the commit and gave no reason.'
          )
        invalidateStatusWatcher(worktreeId)
        // Read the commit while ordinary competing Git writers still face the index lock.
        const log = await runGit(
          [...PLAIN_LOG_CONFIG, 'log', '-1', '--format=%H%x00%P%x00%an%x00%aI%x00%s%x00%b'],
          { cwd: canonicalRoot }
        ).catch(() => undefined)
        receipt = log?.exitCode === 0 ? log.stdout : ''
        try {
          await copyFile(tempIndex, lockPath)
          if (index) await chmod(lockPath, index.mode & 0o777)
          await rename(lockPath, indexPath)
          locked = false
        } catch {
          throw devError(
            'corrupt_state',
            'Git committed, but the updated index could not be saved. Inspect the checkout before retrying.'
          )
        }
      } finally {
        try {
          if (tempDir) await rm(tempDir, { recursive: true, force: true })
        } finally {
          if (locked) await rm(lockPath, { force: true })
        }
      }
      const fields = receipt.replace(/\n$/, '').split(NUL)
      if (fields.length < 5)
        throw devError(
          'corrupt_state',
          'Git committed, but its receipt could not be read. Refresh before retrying.'
        )
      return {
        sha: fields[0] as string,
        parents: (fields[1] ?? '').length > 0 ? (fields[1] as string).split(' ') : [],
        authorName: (fields[2] as string) ?? '',
        authoredAt: (fields[3] as string) ?? '',
        subject: (fields[4] as string) ?? '',
      } satisfies GitCommit
    },

    'dev.git.fetch': async (command) => {
      const body = devOperationDecoders['dev.git.fetch'].request(command.body)
      const { canonicalRoot } = requireLiveWorktree(command)
      const remoteName = safeGitRemote(String(body.remoteName))
      const refsBefore = await remoteRefShas(canonicalRoot, remoteName)
      const args = ['fetch', ...(body.prune === true ? ['--prune'] : []), remoteName]
      if (Array.isArray(body.refspecs) && body.refspecs.length > 0)
        args.push(...(body.refspecs as string[]).slice(0, 64).map(safeGitRefspec))
      const fetchEnv = await input.resolveRemoteEnv?.({
        canonicalRoot,
        remote: remoteName,
        operation: 'dev.git.fetch',
      })
      const fetched = await runGit(args, {
        cwd: canonicalRoot,
        timeoutMs: GIT_CHILD_TIMEOUT_MS,
        maxOutputBytes: 1024 * 1024,
        ...(fetchEnv ? { env: fetchEnv } : {}),
      })
      if (fetched.exitCode !== 0)
        throw (
          httpCredentialRefusal(fetchEnv, fetched.stderr) ??
          devError('remote_unavailable', redactCredentials(fetched.stderr.trim().slice(0, 512)))
        )
      const refsAfter = await remoteRefShas(canonicalRoot, remoteName)
      return {
        remoteName,
        before: refsBefore,
        after: refsAfter,
        observedAt: new Date(now()).toISOString(),
      } satisfies GitFetchResult
    },

    'dev.git.checkpoint': async (command) => {
      const body = devOperationDecoders['dev.git.checkpoint'].request(command.body)
      const { worktreeId, canonicalRoot } = requireLiveWorktree(command)
      const checkpointId = randomUUID()
      const ref = `${CHECKPOINT_REF_PREFIX}${worktreeId}/${checkpointId}`
      const treeSha = await writeSnapshotTree(canonicalRoot)
      const head = await headOf(canonicalRoot)
      // commit-tree always creates the commit; a root commit simply has no -p.
      const parents = head.headSha !== undefined ? ['-p', head.headSha] : []
      const commitArgs = [
        'commit-tree',
        treeSha,
        ...parents,
        '-m',
        `adea checkpoint ${checkpointId}`,
      ]
      const committed = await runGit(commitArgs, {
        cwd: canonicalRoot,
        env: checkpointIdentityEnv(),
      })
      if (committed.exitCode !== 0)
        throw devError('invalid_state', redactCredentials(committed.stderr.trim().slice(0, 512)))
      const commitSha = committed.stdout.trim()
      const updated = await runGit(['update-ref', ref, commitSha], { cwd: canonicalRoot })
      if (updated.exitCode !== 0)
        throw devError('invalid_state', redactCredentials(updated.stderr.trim().slice(0, 512)))
      return {
        id: checkpointId,
        worktreeId,
        ...(head.headSha !== undefined ? { baseSha: head.headSha } : {}),
        treeSha,
        createdAt: new Date(now()).toISOString(),
        ...(body.label !== undefined && String(body.label).length > 0
          ? { label: String(body.label).slice(0, 128) }
          : {}),
      } satisfies GitCheckpoint
    },

    // ── Plain push (#gitlab): any remote, one branch, plan then commit ──────
    'dev.git.pushPlan': async (command) => {
      const body = devOperationDecoders['dev.git.pushPlan'].request(command.body)
      const { worktreeId, canonicalRoot, generation } = requireLiveWorktreeExtended(command)
      const ref = String(body.ref)
      if (!isBranchName(ref)) throw devError('identity_mismatch', 'ref is not a simple branch name')
      const remoteName = safeGitRemote(String(body.remoteName ?? 'origin'))
      const resolved = await runGit(['rev-parse', '--verify', '-q', `refs/heads/${ref}^{commit}`], {
        cwd: canonicalRoot,
      }).catch(() => ({ stdout: '', stderr: '', exitCode: 128 }))
      if (resolved.exitCode !== 0)
        throw devError('base_not_found', `branch ${ref} is unknown to this worktree`)
      const localSha = resolved.stdout.trim()
      if (localSha !== String(body.expectedLocalSha))
        throw devError('stale_version', 'the branch moved on since the caller observed it')
      const remoteUrl = await remoteUrlOf(canonicalRoot, remoteName)
      const blockers: Array<{ code: DevError['code']; message: string }> = []
      const tracking = await runGit(
        ['rev-parse', '--verify', '-q', `refs/remotes/${remoteName}/${ref}`],
        { cwd: canonicalRoot }
      ).catch(() => ({ stdout: '', stderr: '', exitCode: 128 }))
      const remoteSha =
        tracking.exitCode === 0 && PUSH_SHA.test(tracking.stdout.trim())
          ? tracking.stdout.trim()
          : undefined
      if (remoteSha !== undefined && remoteSha !== localSha) {
        const ancestor = await runGit(['merge-base', '--is-ancestor', remoteSha, localSha], {
          cwd: canonicalRoot,
        }).catch(() => ({ exitCode: 1 }))
        if (ancestor.exitCode !== 0)
          blockers.push({
            code: 'remote_changed',
            message: `${remoteName}/${ref} has commits this branch lacks; pull or fetch and merge first`,
          })
      }
      if (remoteSha === localSha)
        blockers.push({
          code: 'already_completed',
          message: `${remoteName}/${ref} already has this commit`,
        })
      const digest = sha256Text(
        JSON.stringify({
          kind: 'push',
          worktreeId,
          generation,
          ref,
          localSha,
          remoteName,
          remoteUrl,
          remoteSha: remoteSha ?? null,
        })
      )
      const planId = randomUUID()
      const expiresAt = now() + PLAN_TTL_MS
      pushPlans.set(planId, {
        worktreeId,
        generation,
        ref,
        localSha,
        remoteName,
        remoteUrl,
        ...(remoteSha !== undefined ? { remoteSha } : {}),
        digest,
        expiresAt,
      })
      return {
        id: planId,
        operation: 'dev.git.pushCommit' as DevOperation,
        scope: input.scope,
        resource: { kind: 'worktree', id: worktreeId, generation },
        factVersions: {
          localSha,
          ref,
          remoteName,
          ...(remoteSha !== undefined ? { remoteSha } : {}),
        },
        steps: [{ id: 'push', kind: 'git_push', targetId: worktreeId, dependsOn: [] }],
        blockers,
        requiredApprovalIds: [],
        digest,
        expiresAt: new Date(expiresAt).toISOString(),
      } satisfies MutationPlan
    },

    'dev.git.pushCommit': async (command) => {
      const body = devOperationDecoders['dev.git.pushCommit'].request(command.body)
      const planId = String(body.planId)
      const entry = pushPlans.get(planId)
      if (!entry || entry.expiresAt <= now())
        throw devError('plan_stale', 'the plan is unknown, expired, or already consumed')
      if (String(body.planDigest) !== entry.digest)
        throw devError('plan_stale', 'the plan digest does not match the issued plan')
      const resource = command.resource
      if (
        resource === undefined ||
        resource.kind !== 'worktree' ||
        resource.id !== entry.worktreeId
      )
        throw devError('identity_mismatch', 'the plan is bound to another worktree resource')
      const { canonicalRoot } = requireWorktreeContext(
        command,
        entry.worktreeId,
        resource.generation
      )
      if (entry.generation !== resource.generation)
        throw devError('stale_generation', 'the plan is bound to another worktree generation')
      // Re-prove the planned facts: the branch still points at the planned commit and the
      // remote still names the planned URL.
      const resolved = await runGit(
        ['rev-parse', '--verify', '-q', `refs/heads/${entry.ref}^{commit}`],
        { cwd: canonicalRoot }
      ).catch(() => ({ stdout: '', stderr: '', exitCode: 128 }))
      if (resolved.exitCode !== 0 || resolved.stdout.trim() !== entry.localSha)
        throw devError('stale_version', 'the branch moved on since the push plan was made')
      if ((await remoteUrlOf(canonicalRoot, entry.remoteName)) !== entry.remoteUrl)
        throw devError('remote_changed', 'the remote changed since the push plan was made')
      const upstreamSet = entry.remoteSha === undefined
      const args = ['push', '-q', ...(upstreamSet ? ['-u'] : [])]
      args.push(entry.remoteName, `refs/heads/${entry.ref}:refs/heads/${entry.ref}`)
      const pushEnv = await input.resolveRemoteEnv?.({
        canonicalRoot,
        remote: entry.remoteName,
        operation: 'dev.git.pushCommit',
      })
      const pushed = await runGit(args, {
        cwd: canonicalRoot,
        timeoutMs: GIT_HOOKED_TIMEOUT_MS,
        maxOutputBytes: 1024 * 1024,
        ...(pushEnv ? { env: pushEnv } : {}),
      }).catch((error: unknown) => ({ stdout: '', exitCode: 128, stderr: String(error) }))
      if (pushed.exitCode !== 0)
        throw httpCredentialRefusal(pushEnv, pushed.stderr) ?? classifyPushFailure(pushed.stderr)
      pushPlans.delete(planId)
      invalidateStatusWatcher(entry.worktreeId)
      // The remote-tracking ref git just updated is the server's answer to this push.
      const after = await runGit(
        ['rev-parse', '--verify', '-q', `refs/remotes/${entry.remoteName}/${entry.ref}`],
        { cwd: canonicalRoot }
      ).catch(() => ({ stdout: '', stderr: '', exitCode: 128 }))
      const remoteSha =
        after.exitCode === 0 && PUSH_SHA.test(after.stdout.trim())
          ? after.stdout.trim()
          : entry.localSha
      const record = input.resolveWorktree(entry.worktreeId)
      return {
        repoId: (record?.repoId ?? entry.worktreeId).slice(0, 128),
        worktreeId: entry.worktreeId,
        ref: entry.ref,
        remoteName: entry.remoteName,
        headSha: entry.localSha,
        remoteSha,
        forced: false,
        upstreamSet,
        observedAt: new Date(now()).toISOString(),
      } satisfies GitPushResult
    },

    'dev.git.discardPlan': async (command) => {
      const body = devOperationDecoders['dev.git.discardPlan'].request(command.body)
      const { worktreeId, canonicalRoot, rootIdentity, ...gate } =
        requireLiveWorktreeExtended(command)
      const specs = pathspecsOf(worktreeId, body.paths, rootIdentity)
      const blockers: Array<{ code: DevError['code']; message: string }> = []
      const { tracked, submodules } = await trackedPaths(canonicalRoot, specs)
      for (const spec of specs) {
        if (!tracked.has(spec)) {
          blockers.push({
            code: 'invalid_state',
            message: `${spec} is untracked; discarding untracked files is not part of this plan`,
          })
          continue
        }
        // Restoring a submodule's folder changes nothing in it: say so, not a discard that did nothing.
        if (submodules.has(spec)) {
          blockers.push({
            code: 'invalid_state',
            message: `${spec} is a submodule; discard its changes from inside it`,
          })
          continue
        }
        const inTheWay = await untrackedInTheWay(canonicalRoot, spec)
        if (inTheWay !== undefined)
          blockers.push({
            code: 'invalid_state',
            message: `Discarding ${spec} would delete the untracked ${inTheWay}. Move it first.`,
          })
      }
      const head = await headOf(canonicalRoot)
      const indexSha = await indexShaOf(canonicalRoot)
      const planId = randomUUID()
      const digest = sha256Text(
        JSON.stringify({
          kind: 'discard',
          worktreeId,
          generation: gate.generation,
          indexSha,
          headSha: head.headSha ?? null,
          paths: [...specs].toSorted(),
        })
      )
      plans.set(planId, {
        kind: 'discard',
        worktreeId,
        paths: specs,
        ...(blockers.length > 0 ? { blocked: true } : {}),
        boundGeneration: gate.generation,
        boundIndexSha: indexSha,
        expiresAt: now() + PLAN_TTL_MS,
      })
      return {
        id: planId,
        operation: 'dev.git.discardCommit' as DevOperation,
        scope: input.scope,
        resource: { kind: 'worktree', id: worktreeId, generation: gate.generation },
        factVersions: {
          indexSha,
          ...(head.headSha !== undefined ? { headSha: head.headSha } : {}),
        },
        steps: [{ id: 'discard', kind: 'git_discard', targetId: worktreeId, dependsOn: [] }],
        blockers,
        requiredApprovalIds: [],
        digest,
        expiresAt: new Date(now() + PLAN_TTL_MS).toISOString(),
      } satisfies MutationPlan
    },

    'dev.git.discardCommit': async (command) => {
      const body = devOperationDecoders['dev.git.discardCommit'].request(command.body)
      // Paired commit: the body names the plan, so the envelope resource is
      // validated against the plan's bound target before anything runs.
      const entry = livePlan(plans, String(body.planId), 'dev.git.discardCommit')
      const resource = command.resource
      if (
        resource === undefined ||
        resource.kind !== 'worktree' ||
        resource.id !== entry.worktreeId
      )
        throw devError('identity_mismatch', 'the plan is bound to another worktree resource')
      const { canonicalRoot, rootIdentity } = requireWorktreeContext(
        command,
        entry.worktreeId,
        resource.generation
      )
      const worktreeId = entry.worktreeId
      if (entry.boundGeneration !== resource.generation)
        throw devError('stale_generation', 'the plan is bound to another worktree generation')
      if (entry.blocked === true)
        throw devError('invalid_state', 'the discard plan has blockers and cannot be carried out')
      const liveIndexSha = await indexShaOf(canonicalRoot)
      if (liveIndexSha !== entry.boundIndexSha)
        throw devError('stale_version', 'the index moved on since the discard plan was made')
      const conflicted = new Set(
        (
          await runGitChecked(['diff', '--name-only', RELATIVE, '--diff-filter=U', '-z'], {
            cwd: canonicalRoot,
          })
        ).stdout.split(NUL)
      )
      for (const [from, paths] of [
        // The unstaged edits only: what the person staged stays staged, and a new file whose
        // first version is staged goes back to that version.
        [[], entry.paths.filter((path) => !conflicted.has(path))],
        // A conflicted file has no staged version: it takes the one of the current branch.
        [['--source=HEAD', '--staged'], entry.paths.filter((path) => conflicted.has(path))],
      ] as const) {
        if (paths.length === 0) continue
        const restored = await runGit(
          [LITERAL_PATHS, 'restore', '-q', ...from, '--worktree', '--', ...paths],
          { cwd: canonicalRoot }
        )
        if (restored.exitCode !== 0)
          throw devError('invalid_state', redactCredentials(restored.stderr.trim().slice(0, 512)))
      }
      plans.delete(String(body.planId))
      invalidateStatusWatcher(worktreeId)
      return statusFromPorcelain(
        worktreeId,
        canonicalRoot,
        rootIdentity,
        STATUS_PAGE_MAX,
        undefined
      )
    },

    'dev.git.restorePlan': async (command) => {
      const body = devOperationDecoders['dev.git.restorePlan'].request(command.body)
      const { worktreeId, canonicalRoot, rootIdentity, ...gate } =
        requireLiveWorktreeExtended(command)
      const checkpointId = String(body.checkpointId)
      const ref = checkpointRef(worktreeId, checkpointId)
      const resolved = await runGit(['rev-parse', '--verify', '-q', `${ref}^{commit}`], {
        cwd: canonicalRoot,
      })
      if (resolved.exitCode !== 0)
        throw devError('checkpoint_corrupt', 'checkpoint ref is unknown to this worktree')
      const specs =
        body.paths !== undefined && Array.isArray(body.paths)
          ? pathspecsOf(worktreeId, body.paths, rootIdentity)
          : undefined
      const head = await headOf(canonicalRoot)
      const indexSha = await indexShaOf(canonicalRoot)
      const planId = randomUUID()
      const digest = sha256Text(
        JSON.stringify({
          kind: 'restore',
          worktreeId,
          generation: gate.generation,
          indexSha,
          headSha: head.headSha ?? null,
          checkpointId,
          paths: specs ? [...specs].toSorted() : null,
        })
      )
      plans.set(planId, {
        kind: 'restore',
        worktreeId,
        paths: specs ?? [],
        checkpointId,
        boundGeneration: gate.generation,
        boundIndexSha: indexSha,
        expiresAt: now() + PLAN_TTL_MS,
      })
      return {
        id: planId,
        operation: 'dev.git.restoreCommit' as DevOperation,
        scope: input.scope,
        resource: { kind: 'worktree', id: worktreeId, generation: gate.generation },
        factVersions: {
          indexSha,
          checkpointId,
          checkpointSha: resolved.stdout.trim(),
          ...(head.headSha !== undefined ? { headSha: head.headSha } : {}),
        },
        steps: [{ id: 'restore', kind: 'git_restore', targetId: worktreeId, dependsOn: [] }],
        blockers: [],
        requiredApprovalIds: [],
        digest,
        expiresAt: new Date(now() + PLAN_TTL_MS).toISOString(),
      } satisfies MutationPlan
    },

    'dev.git.restoreCommit': async (command) => {
      const body = devOperationDecoders['dev.git.restoreCommit'].request(command.body)
      // Paired commit: the body names the plan, so the envelope resource is
      // validated against the plan's bound target before anything runs.
      const entry = livePlan(plans, String(body.planId), 'dev.git.restoreCommit')
      if (entry.kind !== 'restore' || entry.checkpointId === undefined)
        throw devError('plan_stale', 'the plan is not a checkpoint restore')
      const resource = command.resource
      if (
        resource === undefined ||
        resource.kind !== 'worktree' ||
        resource.id !== entry.worktreeId
      )
        throw devError('identity_mismatch', 'the plan is bound to another worktree resource')
      const { canonicalRoot, rootIdentity } = requireWorktreeContext(
        command,
        entry.worktreeId,
        resource.generation
      )
      const worktreeId = entry.worktreeId
      if (entry.boundGeneration !== resource.generation)
        throw devError('stale_generation', 'the plan is bound to another worktree generation')
      const liveIndexSha = await indexShaOf(canonicalRoot)
      if (liveIndexSha !== entry.boundIndexSha)
        throw devError('stale_version', 'the index moved on since the restore plan was made')
      const ref = checkpointRef(worktreeId, entry.checkpointId)
      const args = [
        ...(entry.paths.length > 0 ? [LITERAL_PATHS] : []),
        'restore',
        '-q',
        `--source=${ref}`,
        '--worktree',
        '--staged',
        '--',
        ...(entry.paths.length > 0 ? entry.paths : ['.']),
      ]
      const restored = await runGit(args, { cwd: canonicalRoot })
      if (restored.exitCode !== 0)
        throw devError('invalid_state', redactCredentials(restored.stderr.trim().slice(0, 512)))
      plans.delete(String(body.planId))
      invalidateStatusWatcher(worktreeId)
      return statusFromPorcelain(
        worktreeId,
        canonicalRoot,
        rootIdentity,
        STATUS_PAGE_MAX,
        undefined
      )
    },
  }

  /** The checkpoint id a namespaced ref carries. */
  function checkpointRef(worktreeId: string, checkpointId: string): string {
    if (!/^[0-9a-fA-F-]{8,64}$/.test(checkpointId))
      throw devError('checkpoint_corrupt', 'checkpoint id is malformed')
    return `${CHECKPOINT_REF_PREFIX}${worktreeId}/${checkpointId}`
  }

  function livePlan(
    store: Map<string, PlanEntry>,
    planId: string,
    operation: 'dev.git.discardCommit' | 'dev.git.restoreCommit' | 'dev.git.hunkStagingCommit'
  ): PlanEntry {
    const entry = store.get(planId)
    if (!entry || entry.expiresAt <= now())
      throw devError('plan_stale', 'the plan is unknown, expired, or already consumed')
    if (
      (operation === 'dev.git.discardCommit' && entry.kind !== 'discard') ||
      (operation === 'dev.git.restoreCommit' && entry.kind !== 'restore') ||
      (operation === 'dev.git.hunkStagingCommit' && entry.kind !== 'hunkStaging')
    )
      throw devError('plan_stale', 'the plan does not match this operation')
    return entry
  }

  function requireLiveWorktreeExtended(command: DevCommand): {
    worktreeId: string
    canonicalRoot: string
    rootIdentity: FileIdentityValue
    generation: number
  } {
    const base = requireLiveWorktree(command)
    const record = input.resolveWorktree(base.worktreeId)
    if (!record) throw devError('not_found', 'no worktree context exists for this operation')
    return { ...base, generation: record.generation }
  }

  /** Snapshot the worktree state through a temporary index: read-tree the
   *  current HEAD into a throwaway index file, `add -A` the worktree, then
   *  `write-tree`. The real index and the branch are never touched. */
  async function writeSnapshotTree(canonicalRoot: string): Promise<string> {
    const tempIndexDir = mkdtempSync(join(realpathSync(tmpdir()), 'adea-git-index-'))
    const tempIndex = join(tempIndexDir, 'index')
    try {
      const head = await headOf(canonicalRoot)
      if (head.headSha !== undefined) {
        const read = await runGit(['read-tree', 'HEAD'], {
          cwd: canonicalRoot,
          env: { GIT_INDEX_FILE: tempIndex },
        })
        if (read.exitCode !== 0)
          throw devError('invalid_state', redactCredentials(read.stderr.trim().slice(0, 512)))
      }
      const add = await runGit(['add', '-A', '--', '.'], {
        cwd: canonicalRoot,
        env: { GIT_INDEX_FILE: tempIndex },
        maxOutputBytes: 1024 * 1024,
      })
      if (add.exitCode !== 0)
        throw devError('invalid_state', redactCredentials(add.stderr.trim().slice(0, 512)))
      const write = await runGit(['write-tree'], {
        cwd: canonicalRoot,
        env: { GIT_INDEX_FILE: tempIndex },
      })
      if (write.exitCode !== 0)
        throw devError('invalid_state', redactCredentials(write.stderr.trim().slice(0, 512)))
      return write.stdout.trim()
    } finally {
      rmSync(tempIndexDir, { recursive: true, force: true })
    }
  }

  /** The configured URL of a remote (not `remote get-url`, which applies insteadOf rewrites). */
  async function remoteUrlOf(canonicalRoot: string, remoteName: string): Promise<string> {
    const configured = await runGit(['config', '--get', `remote.${remoteName}.url`], {
      cwd: canonicalRoot,
    }).catch(() => ({ stdout: '', stderr: '', exitCode: 128 }))
    const url = configured.stdout.trim()
    if (configured.exitCode !== 0 || url.length === 0)
      throw devError('invalid_state', `the repository has no ${remoteName} remote configured`)
    return url
  }

  async function remoteRefShas(
    canonicalRoot: string,
    remoteName: string
  ): Promise<Record<string, string>> {
    const refs = await runGit(
      [
        ...PATHSAFE_CONFIG,
        'for-each-ref',
        '--format=%(refname)%00%(objectname)',
        `refs/remotes/${remoteName}`,
      ],
      { cwd: canonicalRoot }
    )
    const map: Record<string, string> = {}
    for (const line of refs.stdout.split('\n')) {
      if (line.trim().length === 0) continue
      const [name, sha] = line.split(NUL)
      if (name !== undefined && sha !== undefined) map[name] = sha
    }
    return map
  }

  async function trackedPaths(
    canonicalRoot: string,
    specs: readonly string[]
  ): Promise<{ tracked: ReadonlySet<string>; submodules: ReadonlySet<string> }> {
    const names = async (...args: string[]): Promise<string[]> => {
      const listing = await runGitChecked(
        [LITERAL_PATHS, ...PATHSAFE_CONFIG, ...args, '-z', '--', ...specs],
        { cwd: canonicalRoot }
      )
      return listing.stdout.split(NUL).filter((entry) => entry.length > 0)
    }
    const [listed, intended] = await Promise.all([
      names('ls-files', '--stage'),
      names('diff', RELATIVE, '--name-only', '--no-renames', '--diff-filter=A'),
    ])
    // `git add -N` lists a file without keeping any of its content, so nothing could restore it.
    const tracked = new Set<string>()
    const submodules = new Set<string>()
    for (const entry of listed) {
      // `<mode> <object> <stage>` TAB `<path>`; mode 160000 is a submodule.
      const path = entry.slice(entry.indexOf('\t') + 1)
      tracked.add(path)
      if (entry.startsWith('160000 ')) submodules.add(path)
    }
    for (const path of intended) tracked.delete(path)
    return { tracked, submodules }
  }

  /** What restoring `spec` would silently delete: a file that took the place of one of its folders,
   *  or the folder that took its own place. */
  async function untrackedInTheWay(
    canonicalRoot: string,
    spec: string
  ): Promise<string | undefined> {
    const segments = spec.split('/')
    for (let depth = 1; depth <= segments.length; depth += 1) {
      const path = segments.slice(0, depth).join('/')
      const stats = await lstat(join(canonicalRoot, path)).catch(() => undefined)
      if (!stats) return undefined
      if (depth < segments.length) {
        if (!stats.isDirectory()) return `file ${path}`
        continue
      }
      if (!stats.isDirectory()) return undefined
      const held = await runGitChecked(
        [LITERAL_PATHS, ...PATHSAFE_CONFIG, 'ls-files', '-z', '--others', '--', path],
        { cwd: canonicalRoot }
      )
      return held.stdout.length > 0 ? `files in ${path}` : undefined
    }
    return undefined
  }

  let registeredCommands = 0
  for (const [operation, handler] of Object.entries(handlers)) {
    if (!handler) continue
    input.authority.registerCommandProvider(operation as DevOperation, async (command) => {
      try {
        return await handler(command)
      } catch (error) {
        throw mapGitError(error)
      }
    })
    registeredCommands += 1
  }
  return { commands: Object.keys(handlers) as DevOperation[], registeredCommands, statusWatchers }
}

function workspacePath(
  worktreeId: string,
  rootIdentity: FileIdentityValue,
  relativePath: string
): { worktreeId: string; rootIdentity: FileIdentityValue; relativePath: string } {
  return { worktreeId, rootIdentity: { ...rootIdentity }, relativePath }
}

function pinMatches(pinned: unknown, rootIdentity: FileIdentityValue): boolean {
  const candidate = pinned as FileIdentityValue | undefined
  return (
    !!candidate &&
    typeof candidate === 'object' &&
    candidate.device === rootIdentity.device &&
    candidate.inode === rootIdentity.inode &&
    candidate.mtimeNs === rootIdentity.mtimeNs &&
    candidate.size === rootIdentity.size
  )
}

/** Narrow a decoded `DiffHunk` selection into a `HunkSelection` pinned to
 *  this worktree: the path re-proves its root pin and grammar, the header
 *  quadruple must be non-negative safe integers. */
function hunkSelectionOf(
  worktreeId: string,
  hunk: unknown,
  rootIdentity: FileIdentityValue
): HunkSelection {
  const candidate = hunk as
    | {
        path?: unknown
        oldStart?: unknown
        oldLines?: unknown
        newStart?: unknown
        newLines?: unknown
      }
    | undefined
  if (!candidate || typeof candidate !== 'object')
    throw devError('invalid_state', 'hunk selection must be a DiffHunk')
  const relativePath = workspaceRelativeSpec(worktreeId, candidate.path, rootIdentity)
  const ranges = [candidate.oldStart, candidate.oldLines, candidate.newStart, candidate.newLines]
  if (
    ranges.some((value) => typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
  )
    throw devError('invalid_state', 'hunk selection ranges must be non-negative integers')
  return {
    relativePath,
    oldStart: candidate.oldStart as number,
    oldLines: candidate.oldLines as number,
    newStart: candidate.newStart as number,
    newLines: candidate.newLines as number,
  }
}

function workspaceRelativeSpec(
  worktreeId: string,
  bodyPath: unknown,
  rootIdentity: FileIdentityValue
): string {
  const candidate = bodyPath as
    | { worktreeId?: unknown; rootIdentity?: unknown; relativePath?: unknown }
    | undefined
  if (
    !candidate ||
    typeof candidate !== 'object' ||
    typeof candidate.relativePath !== 'string' ||
    candidate.relativePath.length === 0 ||
    candidate.worktreeId !== worktreeId ||
    !pinMatches(candidate.rootIdentity, rootIdentity)
  )
    throw devError('identity_mismatch', 'diff path is not bound to this worktree')
  if (
    candidate.relativePath !== '.' &&
    (candidate.relativePath.includes('\0') ||
      candidate.relativePath.includes('\\') ||
      candidate.relativePath.startsWith('/') ||
      candidate.relativePath
        .split('/')
        .some((part) => part.length === 0 || part === '.' || part === '..'))
  )
    throw devError('invalid_state', 'git pathspec must be a normalized worktree-relative path')
  return candidate.relativePath
}

function checkpointIdentityEnv(): Record<string, string> {
  return {
    GIT_AUTHOR_NAME: 'adea-checkpoint',
    GIT_AUTHOR_EMAIL: 'checkpoint@adea.local',
    GIT_COMMITTER_NAME: 'adea-checkpoint',
    GIT_COMMITTER_EMAIL: 'checkpoint@adea.local',
  }
}

function mapGitError(error: unknown): unknown {
  const candidate = error as { code?: unknown; message?: unknown; retryable?: unknown }
  if (
    candidate &&
    typeof candidate.code === 'string' &&
    typeof candidate.message === 'string' &&
    (candidate.retryable === undefined || typeof candidate.retryable === 'boolean')
  ) {
    if (candidate.retryable === undefined)
      return devError(candidate.code as DevError['code'], redactCredentials(candidate.message))
    return {
      ...candidate,
      message: redactCredentials(candidate.message),
    }
  }
  return error instanceof Error
    ? devError('invalid_state', redactCredentials(error.message))
    : devError('invalid_state', 'git operation failed')
}
