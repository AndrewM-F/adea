// The sandbox guest bridge on the host (adea#338, adea#329): the Dev reads Files, search and
// Source control need, answered from inside the session's sandbox through `sbx exec`. The guest's
// working folder comes from the session's record (the provider asked the guest for it); nothing
// here reads the base checkout or any other host path, and a sandbox that is not running is
// refused rather than started. Git mutations run through the separate index operation.
//
// Every script gets the guest folder as `$1` and its inputs as further arguments, never as shell
// text. Paths are worktree-relative, normalized and checked before they reach the guest.
import { createHash } from 'node:crypto'

import type {
  DiffHunk,
  FileEntry,
  FileIdentity,
  FileReadResult,
  GitCommit,
  GitStatus,
  SearchMatch,
  WorkspacePath,
} from '../../../../../../../packages/types/src/dev-runtime'
import {
  SANDBOX_GUEST_ROOT_IDENTITY,
  type SandboxGuestOperation,
} from '../../../../../../../packages/types/src/sandbox-session'
import { decodeDevStreamRelayBase64 } from '../../../../../../../packages/types/src/dev-runtime-video'
import { SANDBOX_FILE_WINDOW_MAX_BYTES } from '../../../../../../../packages/types/src/sandbox-guest-operations'
import { analyzeBytes } from '../../files/content-analysis'
import { parseBranchLine, parsePorcelainZ, parseUnifiedDiff } from '../../git/register'
import type { SbxResult } from './sbx'

/** One guest read, as `dev.sandbox.guest` carries it. */
export type SandboxGuestRequest = Readonly<{
  operation: SandboxGuestOperation
  expectedGeneration?: number
  /** The worktree id the client's pane names; echoed in every path, never resolved on the host. */
  worktreeId: string
  path?: string
  offset?: string
  length?: number
  query?: string
  mode?: 'worktree' | 'staged' | 'commit'
  ref?: string
  includeHidden?: boolean
  cursor?: string
  limit?: number
}>

/** Runs one script in the guest's working folder (`$1`); `args` follow as `$2`, `$3`... */
export type GuestRun = (
  script: string,
  args?: readonly string[],
  timeoutMs?: number
) => Promise<SbxResult>

export class SandboxGuestError extends Error {
  constructor(
    readonly code:
      | 'invalid_state'
      | 'not_found'
      | 'path_escape'
      | 'file_changed'
      | 'limit_exceeded'
      | 'stale_version'
      | 'corrupt_state'
      | 'unavailable',
    message: string
  ) {
    super(message)
    this.name = 'SandboxGuestError'
  }
}

const SEPARATOR = '\u001eADEA\u001e'
const LIST_MAX = 500
const SEARCH_MAX = 2_000
const SEARCH_LINE_MAX_BYTES = 8_192
const FIND_MAX = 200
const DIFF_MAX = 10_000
const HISTORY_MAX = 500

// Both file commands operate from a physically resolved directory. A symlink in a relative
// path may resolve inside the guest checkout, but must never lead to another guest folder.
export const ENTER_GUEST_DIRECTORY = [
  'cd -P -- "$1"',
  'root=$(pwd -P)',
  '{ [ "$root" = "$1" ] || exit 73; }',
  'cd -P -- "./$2"',
  'directory=$(pwd -P && printf .)',
  'directory=${directory%??}',
  'case "$directory" in "$root"|"${root%/}"/*) ;; *) exit 73 ;; esac',
].join(' && ')

/** A normalized worktree-relative path: `.` for the root, never absolute, never `..`. */
export function guestRelativePath(value: string | undefined): string {
  const path = value ?? '.'
  if (path === '' || path === '.') return '.'
  if (
    path.includes('\0') ||
    path.includes('\\') ||
    path.startsWith('/') ||
    path.split('/').some((part) => part === '' || part === '.' || part === '..')
  )
    throw new SandboxGuestError('path_escape', 'the path is outside the session folder')
  return path
}

export function guestFilePath(target: string): { parent: string; name: string } {
  const slash = target.lastIndexOf('/')
  return { parent: slash < 0 ? '.' : target.slice(0, slash), name: target.slice(slash + 1) }
}

// Verify the open file descriptor before reading and use it for both the bytes and file facts.
// The path cannot be swapped after this check to point dd at a different file.
const READ_GUEST_FILE = [
  ENTER_GUEST_DIRECTORY,
  'file="./$3"',
  '{ [ ! -L "$file" ] || exit 73; }',
  '{ [ -f "$file" ] || exit 74; }',
  'exec 3< "$file"',
  'opened=$(readlink -n /proc/self/fd/3 && printf .)',
  '{ [ "$opened" = "${directory%/}/$3." ] || exit 73; }',
  '{ [ -f /proc/self/fd/3 ] || exit 74; }',
  "find -L /proc/self/fd/3 -maxdepth 0 -printf '%D\\t%i\\t%s\\t%T@\\n'",
  '{ dd iflag=skip_bytes,count_bytes skip="$4" count="$5" status=none <&3 | base64 -w 0; }',
  "printf '\\n'",
  "find -L /proc/self/fd/3 -maxdepth 0 -printf '%D\\t%i\\t%s\\t%T@\\n'",
].join(' && ')

async function readGuestFileWindow(
  run: GuestRun,
  request: SandboxGuestRequest,
  observedAt: string
): Promise<Omit<FileReadResult, 'bytes'> & { bytes: string }> {
  const target = guestRelativePath(request.path)
  if (target === '.') throw new SandboxGuestError('not_found', 'Choose a file in the sandbox.')
  const { parent, name } = guestFilePath(target)
  const offset = BigInt(request.offset ?? '0')
  const length = Math.min(
    request.length ?? SANDBOX_FILE_WINDOW_MAX_BYTES,
    SANDBOX_FILE_WINDOW_MAX_BYTES
  )
  const pastSeekLimit = offset > 0x7fff_ffff_ffff_ffffn
  const stdout = checked(
    await run(
      READ_GUEST_FILE,
      [parent, name, pastSeekLimit ? '0' : offset.toString(), String(pastSeekLimit ? 0 : length)],
      5_000
    ),
    'reading the file'
  )
  const [before, encoded, after, tail, ...extra] = stdout.split('\n')
  if (!before || encoded === undefined || after === undefined || tail !== '' || extra.length > 0)
    throw new SandboxGuestError('unavailable', 'The guest returned an invalid file window.')
  if (before !== after)
    throw new SandboxGuestError('file_changed', 'The file changed during the read.')
  const identity = parseGuestFileFacts(before)
  const bytes = encoded === '' ? new Uint8Array() : decodeDevStreamRelayBase64(encoded, length)
  const fileSize = BigInt(identity.size)
  const remaining = fileSize > offset ? fileSize - offset : 0n
  const expected = remaining < BigInt(length) ? remaining : BigInt(length)
  if (BigInt(bytes.length) !== expected)
    throw new SandboxGuestError('unavailable', 'The guest returned an incomplete file window.')
  return {
    entry: {
      path: workspacePath(request.worktreeId, target),
      identity: {
        ...identity,
        ...(offset === 0n && expected === fileSize
          ? { contentSha256: createHash('sha256').update(bytes).digest('hex') }
          : {}),
      },
      kind: 'file',
      size: identity.size,
      observedAt,
    },
    offset: offset.toString(),
    bytes: encoded,
    eof: offset + BigInt(bytes.byteLength) >= fileSize,
    ...analyzeBytes(bytes),
  }
}

export function parseGuestFileFacts(line: string): FileIdentity {
  const match = /^(\d+)\t(\d+)\t(\d+)\t(\d+(?:\.\d+)?)$/.exec(line)
  if (!match)
    throw new SandboxGuestError('unavailable', 'The guest returned invalid file metadata.')
  const [, device, inode, size, mtime] = match
  return { device, inode, size: size!, mtimeNs: secondsToNs(mtime!) }
}

/** A ref that is one git name and cannot be read as an option. */
function guestRef(value: string): string {
  if (!/^[A-Za-z0-9._/@^~{}-]+$/.test(value) || value.startsWith('-') || value.includes('..'))
    throw new SandboxGuestError('invalid_state', 'the ref is not a valid git name')
  return value
}

/** `find -printf %T@` seconds (with a fraction) as integer nanoseconds. */
export function secondsToNs(value: string): string {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(value.trim())
  if (!match) return '0'
  const fraction = (match[2] ?? '').padEnd(9, '0').slice(0, 9)
  return (BigInt(match[1]!) * 1_000_000_000n + BigInt(fraction)).toString()
}

export function workspacePath(worktreeId: string, relativePath: string): WorkspacePath {
  return { worktreeId, rootIdentity: { ...SANDBOX_GUEST_ROOT_IDENTITY }, relativePath }
}

const KINDS: Readonly<Record<string, FileEntry['kind']>> = {
  d: 'directory',
  f: 'file',
  l: 'symlink',
}

/** `find -printf '%y\t%s\t%T@\t%P\0'` records as entries under `parent`. */
export function parseFindEntries(
  stdout: string,
  worktreeId: string,
  parent: string,
  observedAt: string
): FileEntry[] {
  const entries: FileEntry[] = []
  for (const line of stdout.split('\0')) {
    if (!line) continue
    const [type = '', size = '0', mtime = '0', ...rest] = line.split('\t')
    const name = rest.join('\t')
    if (!name || name.includes('/')) continue
    const relativePath = parent === '.' ? name : `${parent}/${name}`
    const bytes = /^\d+$/.test(size) ? size : '0'
    entries.push({
      path: workspacePath(worktreeId, relativePath),
      identity: { mtimeNs: secondsToNs(mtime), size: bytes },
      kind: KINDS[type] ?? 'special',
      size: bytes,
      observedAt,
    })
  }
  return entries.toSorted((left, right) =>
    left.path.relativePath < right.path.relativePath ? -1 : 1
  )
}

/** `git grep -n --column -z` lines: `path\0line\0column\0text`. */
function parseGrepMatches(stdout: string, worktreeId: string, query: string): SearchMatch[] {
  const matches: SearchMatch[] = []
  for (const line of stdout.split('\n')) {
    const [path, lineNumber, column, ...text] = line.split('\0')
    if (!path || !lineNumber || !column) continue
    const preview = text.join('\0')
    // Git counts the column in bytes; the preview is marked by character.
    const bytes = Buffer.from(preview)
    const before = Math.max(0, Number(column) - 1)
    // Past the cut there is nothing to count characters in.
    const start = before > bytes.length ? before : bytes.subarray(0, before).toString().length
    matches.push({
      path: workspacePath(worktreeId, path),
      identity: { ...SANDBOX_GUEST_ROOT_IDENTITY },
      line: Number(lineNumber),
      column: start + 1,
      preview: preview.slice(0, 1_000),
      ranges: [{ start, end: start + query.length }],
    })
  }
  return matches
}

/** An offset cursor: the pages a guest read answers are slices of one ordered listing. */
function offsetOf(cursor: string | undefined): number {
  if (cursor === undefined) return 0
  const match = /^o(\d{1,9})$/.exec(cursor)
  if (!match) throw new SandboxGuestError('invalid_state', 'the cursor is not one this bridge made')
  return Number(match[1])
}

function page<T>(items: readonly T[], start: number, limit: number, observedAt: string) {
  const slice = items.slice(start, start + limit)
  const next = start + limit < items.length ? `o${start + limit}` : undefined
  return { items: slice, ...(next !== undefined ? { nextCursor: next } : {}), observedAt }
}

function checked(result: SbxResult, what: string): string {
  if (result.exitCode === 73)
    throw new SandboxGuestError('path_escape', 'the path is outside the session folder')
  if (result.exitCode === 74)
    throw new SandboxGuestError('not_found', 'Only regular files in the sandbox can be opened.')
  if (result.exitCode !== 0) {
    const tail = result.stderr.trim().split(/\r?\n/).at(-1)?.slice(0, 300) ?? ''
    throw new SandboxGuestError(
      /no such file|not a directory|cannot access/i.test(tail) ? 'not_found' : 'unavailable',
      tail ? `${what}: ${tail}` : `${what} failed in the sandbox`
    )
  }
  return result.stdout
}

/** Answers one guest read with the reply value of the read it stands for. */
export async function answerGuestRead(
  run: GuestRun,
  request: SandboxGuestRequest,
  now: () => Date = () => new Date()
): Promise<unknown> {
  const observedAt = now().toISOString()
  const { worktreeId } = request
  switch (request.operation) {
    case 'dev.files.read':
      return readGuestFileWindow(run, request, observedAt)
    case 'dev.files.list': {
      const parent = guestRelativePath(request.path)
      const stdout = checked(
        await run(
          `${ENTER_GUEST_DIRECTORY} && find . -mindepth 1 -maxdepth 1 -printf '%y\\t%s\\t%T@\\t%P\\0'`,
          [parent]
        ),
        'listing the folder'
      )
      let entries = parseFindEntries(stdout, worktreeId, parent, observedAt)
      if (request.includeHidden === false)
        entries = entries.filter(
          (entry) => !entry.path.relativePath.split('/').at(-1)!.startsWith('.')
        )
      const limit = Math.min(request.limit ?? LIST_MAX, LIST_MAX)
      return page(entries, offsetOf(request.cursor), limit, observedAt)
    }
    case 'dev.files.stat': {
      const target = guestRelativePath(request.path)
      const { parent, name } = guestFilePath(target)
      const stdout = checked(
        await run(
          `${ENTER_GUEST_DIRECTORY} && find "./$3" -maxdepth 0 -printf '%y\\t%s\\t%T@\\t%f\\0'`,
          [parent, name]
        ),
        'reading the entry'
      )
      const [entry] = parseFindEntries(stdout, worktreeId, parent, observedAt)
      if (!entry || (target !== '.' && entry.path.relativePath !== target))
        throw new SandboxGuestError('not_found', 'the entry is not in the sandbox')
      return target === '.' ? { ...entry, path: workspacePath(worktreeId, '.') } : entry
    }
    case 'dev.files.search': {
      const query = request.query ?? ''
      if (!query) throw new SandboxGuestError('invalid_state', 'search needs a query')
      const limit = Math.min(request.limit ?? SEARCH_MAX, SEARCH_MAX)
      const start = offsetOf(request.cursor)
      // Tracked and untracked files git does not ignore, as the Files search reads a worktree.
      // Each line is cut: one hit in a minified bundle would bring the whole bundle.
      const result = await run(
        `cd "$1" && git -c core.quotepath=off grep --no-color -n -z --column -I -i --fixed-strings --untracked -e "$2" -- . | head -n "$3" | LC_ALL=C cut -b "1-${SEARCH_LINE_MAX_BYTES}"`,
        [query, String(start + limit + 1)],
        60_000
      )
      // The pipe ends well whatever `git grep` did: no hits and an error is not "nothing found".
      const failed = !result.stdout && /^(?:fatal|error): /m.test(result.stderr)
      const stdout = checked(failed ? { ...result, exitCode: 1 } : result, 'search')
      return page(parseGrepMatches(stdout, worktreeId, query), start, limit, observedAt)
    }
    case 'dev.files.find': {
      const query = (request.query ?? '').toLowerCase()
      const limit = Math.min(request.limit ?? FIND_MAX, FIND_MAX)
      const stdout = checked(
        await run('cd "$1" && git -c core.quotepath=off ls-files -z -co --exclude-standard'),
        'finding files'
      )
      const paths = [...new Set(stdout.split('\0').filter(Boolean))]
        .filter((path) => path.toLowerCase().includes(query))
        .toSorted((left, right) => left.length - right.length || (left < right ? -1 : 1))
      return page(
        paths.map((path) => workspacePath(worktreeId, path)),
        0,
        limit,
        observedAt
      )
    }
    case 'dev.git.status': {
      const stdout = checked(
        await run(
          [
            'cd "$1"',
            // No index refresh: its lock would fail a commit the session's agent makes meanwhile.
            'GIT_OPTIONAL_LOCKS=0 git -c core.quotepath=off status --porcelain=v1 -z --branch --untracked-files=all',
            `printf '${SEPARATOR}'`,
            'git rev-parse --verify -q HEAD || true',
            `printf '${SEPARATOR}'`,
            // Digested there, as a change of the index checks it: the list of a large checkout is
            // megabytes, and a name that is not UTF-8 would not survive the way here.
            'git -c core.quotepath=off ls-files --stage -z | sha256sum',
          ].join(' && '),
          [],
          60_000
        ),
        'reading git status'
      )
      const [porcelain = '', head = '', index = ''] = stdout.split(SEPARATOR)
      const indexSha = /^[0-9a-f]{64}/.exec(index)?.[0]
      if (!indexSha) throw new SandboxGuestError('unavailable', 'The guest index is not readable.')
      const { branchLine, records } = parsePorcelainZ(porcelain)
      const branch = parseBranchLine(branchLine)
      const headSha = head.trim()
      const limit = Math.min(request.limit ?? 500, 500)
      const start = offsetOf(request.cursor)
      const status: GitStatus = {
        worktreeId,
        ...(branch.headRef !== undefined ? { headRef: branch.headRef } : {}),
        ...(/^[0-9a-f]{40,64}$/.test(headSha) ? { headSha } : {}),
        indexSha,
        entries: records.slice(start, start + limit).map((record) => ({
          path: workspacePath(worktreeId, record.path),
          staged: record.x === ' ' ? '.' : record.x,
          unstaged: record.y === ' ' ? '.' : record.y,
          untracked: record.x === '?',
        })),
        observedAt,
      }
      return status
    }
    case 'dev.git.diff': {
      const mode = request.mode ?? 'worktree'
      const target = request.path !== undefined ? guestRelativePath(request.path) : ''
      // `--ours`: a conflicted file against this branch's version, as on this computer. Git's own
      // combined diff of it has no two-sided hunks to read.
      const side = mode === 'staged' ? '--cached ' : '--ours '
      const common = '--no-color --no-ext-diff --src-prefix=a/ --dst-prefix=b/ --unified=3'
      // The path, when there is one, is its own argument (`$2`), never shell text, and one file:
      // `[slug]` is a folder's name, not a pattern.
      const paths = target ? '"$2"' : ''
      // `git diff` rewrites the index for a file that was only touched, optional locks or not.
      const script =
        mode === 'commit'
          ? `cd "$1" && GIT_LITERAL_PATHSPECS=1 git -c core.quotepath=off diff-tree -p --root ${common} "$3" -- ${paths}`
          : `cd "$1" && GIT_OPTIONAL_LOCKS=0 GIT_LITERAL_PATHSPECS=1 git -c diff.autoRefreshIndex=false -c core.quotepath=off diff ${side}${common} -- ${paths}`
      const ref = mode === 'commit' ? guestRef(request.ref ?? '') : ''
      const stdout = checked(await run(script, [target, ref], 60_000), 'reading the diff')
      const hunks: DiffHunk[] = parseUnifiedDiff(stdout).map((hunk) => ({
        path: workspacePath(worktreeId, hunk.newPath),
        ...(hunk.oldPath !== undefined && hunk.oldPath !== hunk.newPath
          ? { oldPath: workspacePath(worktreeId, hunk.oldPath) }
          : {}),
        oldStart: hunk.oldStart,
        oldLines: hunk.oldLines,
        newStart: hunk.newStart,
        newLines: hunk.newLines,
        lines: hunk.lines,
      }))
      const limit = Math.min(request.limit ?? DIFF_MAX, DIFF_MAX)
      return page(hunks, offsetOf(request.cursor), limit, observedAt)
    }
    case 'dev.git.history': {
      const limit = Math.min(request.limit ?? HISTORY_MAX, HISTORY_MAX)
      const skip = offsetOf(request.cursor)
      const format = `${['%H', '%P', '%an', '%aI', '%s', '%b'].join('%x00')}%x1e`
      const ref = request.ref !== undefined ? guestRef(request.ref) : 'HEAD'
      const result = await run(
        'cd "$1" && git log --max-count="$2" --skip="$3" --format="$4" "$5" --',
        [String(limit + 1), String(skip), format, ref],
        60_000
      )
      // A guest branch with no commits yet has no history to show.
      const stdout =
        result.exitCode !== 0 &&
        /does not have any commits|unknown revision|bad revision 'HEAD'/i.test(result.stderr)
          ? ''
          : checked(result, 'reading history')
      const records = stdout.split('\u001e').filter((record) => record.trim().length > 0)
      const commits: GitCommit[] = records.slice(0, limit).map((record) => {
        const fields = record.replace(/^\n/, '').split('\0')
        const body = (fields[5] ?? '').trim()
        return {
          sha: fields[0] ?? '',
          parents: (fields[1] ?? '').length > 0 ? fields[1]!.split(' ') : [],
          authorName: fields[2] ?? '',
          authoredAt: fields[3] ?? '',
          subject: fields[4] ?? '',
          ...(body ? { body } : {}),
        }
      })
      return {
        items: commits,
        ...(records.length > limit ? { nextCursor: `o${skip + limit}` } : {}),
        observedAt,
      }
    }
  }
}
