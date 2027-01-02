// A Worktree session's own worktree through the session's life on the archive shelf (#336 Q32).
//
// A Worktree session is given one worktree of its own, so the session and its worktree are archived,
// restored and deleted together:
// - archive: the worktree is archived with its session (lossless: folder, branch and files stay),
//   unless another live session still works in it;
// - restore: the worktree comes back with its session;
// - delete: the worktree's uncommitted changes (`changes.diff`, tracked files only; `staged.diff`
//   too when a file was staged and then changed again) and untracked files (`untracked/`, byte for byte, their paths in `untracked.txt`) are saved to ADEA's handoff
//   folder first, then the worktree folder is removed through the worktree service's cleanup. The
//   branch, with every commit on it, is never deleted here. A part that cannot be saved refuses the
//   delete and the worktree is kept.
// Reads never change the worktree's index: `git status` and `git diff HEAD` only.
// A worktree another session also uses, a checkout, an adopted (external) worktree, or one whose
// project was removed is left alone.
import { isUtf8 } from 'node:buffer'
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'

import { RUNTIME_SESSION_WORK_FILES_MAX } from '../../../../../../packages/types/src/dev-runtime'
import type { ExecutionMode } from '../../../../../../packages/types/src/execution-mode'
import type { DevScope } from '../authority'
import { WorktreeError } from '../worktrees/errors'
import { flushTree } from '../worktrees/flush-tree'
import type { WorktreeRecord, WorktreeService } from '../worktrees/service'

/** A host git command in a folder. */
type WorktreeHostGit = (
  args: readonly string[],
  cwd: string,
  options?: Readonly<{ maxOutputBytes?: number; stdout?: 'text' | 'bytes' }>
) => Promise<Readonly<{ exitCode: number; stdout: string; stderr: string }>>

/** The fields of a stored session this needs. */
export type WorktreeEnvironmentSession = Readonly<{
  id: string
  worktreeId?: string | undefined
  executionMode?: ExecutionMode | undefined
  archived?: boolean | undefined
}>

/** Unsaved work a delete would take out of the worktree, with where it is saved first. */
type WorktreeSessionWork = Readonly<{
  uncommitted: number
  untracked: number
  savedTo: string
  files?: readonly string[]
}>

export type WorktreeSessionEnvironmentInput = Readonly<{
  scope: DevScope
  worktrees: Pick<
    WorktreeService,
    | 'listRepos'
    | 'getWorktree'
    | 'archiveWorktree'
    | 'unarchiveWorktree'
    | 'planCleanup'
    | 'commitCleanup'
  >
  /** Every local session, archived ones too: a worktree shared with another stays. */
  sessions: () => readonly WorktreeEnvironmentSession[]
  /** Where a delete saves each worktree's work, in a folder named after the worktree. */
  handoffDir: string
  git: WorktreeHostGit
}>

export type WorktreeSessionEnvironment = Readonly<{
  /** The worktree the session owns alone, when it is a Worktree session's own. */
  owned(session: WorktreeEnvironmentSession): WorktreeRecord | undefined
  archive(session: WorktreeEnvironmentSession): void
  restore(session: WorktreeEnvironmentSession): void
  /** Undefined when a delete would leave the worktree; throws when it cannot be read. */
  readWork(session: WorktreeEnvironmentSession): Promise<WorktreeSessionWork | undefined>
  /** Saves the work, then removes the worktree folder; the branch stays. */
  remove(session: WorktreeEnvironmentSession): Promise<{ savedTo: string } | undefined>
}>

/**
 * How a delete's export takes a diff: one `git apply` reads back, whatever colour, diff tool or
 * text conversion the person's git shows diffs with.
 */
export const EXPORT_DIFF_FLAGS = [
  '--binary',
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--src-prefix=a/',
  '--dst-prefix=b/',
  '--submodule=short',
  '--unified=3',
] as const

/** Every file name of a very large worktree: a `node_modules` nothing ignores is megabytes. */
const LIST_MAX_BYTES = 256 * 1024 * 1024

/** Copies one listed file whose name is not UTF-8, so no text names it: by its bytes. */
function copyNamedInBytes(root: string, name: Buffer, copies: string): void {
  const under = (folder: string, path: Buffer) => Buffer.concat([Buffer.from(folder + sep), path])
  const from = under(root, name)
  const to = under(copies, name)
  mkdirSync(to.subarray(0, to.lastIndexOf(sep)), { recursive: true, mode: 0o700 })
  if (lstatSync(from).isSymbolicLink()) {
    rmSync(to, { force: true })
    symlinkSync(readlinkSync(from, { encoding: 'buffer' }), to)
  } else copyFileSync(from, to)
}

const GIT_ESCAPES: Readonly<Record<string, number>> = {
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
}

/** A path as git prints it: a quoted one has its escapes undone (`\303\251` is one `é`). */
export function unquoteGitPath(path: string): string {
  if (path.length < 2 || !path.startsWith('"') || !path.endsWith('"')) return path
  const inner = path.slice(1, -1)
  // One allocation sized for the worst case (a lone backslash-escaped surrogate
  // unit can expand to a replacement character), then one write per run/escape.
  const bytes = Buffer.allocUnsafe(inner.length * 3)
  let written = 0
  let at = 0
  while (at < inner.length) {
    if (inner.charCodeAt(at) !== 92) {
      let end = at + 1
      while (end < inner.length && inner.charCodeAt(end) !== 92) end += 1
      written += bytes.write(inner.slice(at, end), written, 'utf8')
      at = end
      continue
    }
    const next = inner[at + 1]
    if (next === undefined) {
      at += 1
      continue
    }
    if (inner.length >= at + 4) {
      const second = inner[at + 2]!
      const third = inner[at + 3]!
      if (
        next >= '0' &&
        next <= '7' &&
        second >= '0' &&
        second <= '7' &&
        third >= '0' &&
        third <= '7'
      ) {
        bytes[written++] =
          (((next.charCodeAt(0) - 48) << 6) |
            ((second.charCodeAt(0) - 48) << 3) |
            (third.charCodeAt(0) - 48)) &
          0xff
        at += 4
        continue
      }
    }
    const escaped = GIT_ESCAPES[next]
    if (escaped !== undefined) bytes[written++] = escaped
    else written += bytes.write(next, written, 'utf8')
    at += 2
  }
  return bytes.toString('utf8', 0, written)
}

/** One `git status --porcelain` line's path: a rename names its new path, unquoted. */
function porcelainPathOf(line: string): string {
  const path = line.slice(3)
  const first = line.charCodeAt(0)
  const second = line.charCodeAt(1)
  // Only a rename or copy names two paths; a name with a space or an arrow in it is quoted.
  if ((first === 82 || first === 67 || second === 82 || second === 67) && path.includes(' -> ')) {
    const arrow = path.lastIndexOf(' -> ')
    return unquoteGitPath(path.slice(arrow + 4))
  }
  return unquoteGitPath(path)
}

/**
 * The paths of `git status --porcelain` lines (a rename names its new path), the first
 * `RUNTIME_SESSION_WORK_FILES_MAX`, unquoted as git quotes them.
 */
export function porcelainPaths(lines: readonly string[]): string[] {
  const limit = Math.min(lines.length, RUNTIME_SESSION_WORK_FILES_MAX)
  const paths: string[] = []
  for (let at = 0; at < limit; at += 1) paths.push(porcelainPathOf(lines[at]!))
  return paths
}

/** Whether `git status --porcelain` names a file that was staged and then changed again. */
export const stagedAndChanged = (stdout: string): boolean => /^[^ ?!]{2} /m.test(stdout)

type WorktreeStatusCounts = Readonly<{
  uncommitted: number
  untracked: number
  files?: readonly string[]
}>

/** One pass over porcelain output: counts every nonblank line and quotes only the first paths. */
function scanWorktreeStatus(stdout: string, collectFiles: boolean): WorktreeStatusCounts {
  let lines = 0
  let untracked = 0
  let files: string[] | undefined
  let start = 0
  while (start <= stdout.length) {
    const newline = stdout.indexOf('\n', start)
    const end = newline === -1 ? stdout.length : newline
    let contentEnd = end
    if (newline !== -1 && contentEnd > start && stdout.charCodeAt(contentEnd - 1) === 13)
      contentEnd -= 1
    if (contentEnd > start) {
      const line = stdout.slice(start, contentEnd)
      if (line.trim() !== '') {
        lines += 1
        if (line.startsWith('?? ')) untracked += 1
        if (collectFiles && (files === undefined || files.length < RUNTIME_SESSION_WORK_FILES_MAX))
          (files ??= []).push(porcelainPathOf(line))
      }
    }
    if (newline === -1) break
    start = newline + 1
  }
  return {
    uncommitted: lines - untracked,
    untracked,
    ...(files?.length ? { files } : {}),
  }
}

/** `git status --porcelain` counts: tracked changes and untracked (not ignored) files, with the
 *  first few paths so a delete's confirm can name them. */
export function countWorktreeStatus(stdout: string): WorktreeStatusCounts {
  return scanWorktreeStatus(stdout, true)
}

export function createWorktreeSessionEnvironment(
  input: WorktreeSessionEnvironmentInput
): WorktreeSessionEnvironment {
  const find = (worktreeId: string): WorktreeRecord | undefined => {
    try {
      return input.worktrees.getWorktree(input.scope, worktreeId)
    } catch (error) {
      if (error instanceof WorktreeError && error.code === 'not_found') return undefined
      throw error
    }
  }

  /** A Worktree session's own ADEA-made worktree, whatever its archive state. */
  function worktreeOf(session: WorktreeEnvironmentSession): WorktreeRecord | undefined {
    if (!session.worktreeId) return undefined
    // Sessions made before modes have none: an ADEA worktree of their own is a Worktree session's.
    if ((session.executionMode ?? 'worktree') !== 'worktree') return undefined
    const record = find(session.worktreeId)
    if (!record || record.kind !== 'managed' || record.provenance !== 'adea') return undefined
    if (record.lifecycle === 'quarantined' || record.lifecycle === 'cleaned') return undefined
    // Its project was removed, which leaves the files where they are: the folder is no longer
    // ADEA's to change, and its session can still be deleted.
    let repoFound = false
    for (const repo of input.worktrees.listRepos(input.scope)) {
      if (repo.id === record.repoId) {
        repoFound = true
        break
      }
    }
    return repoFound ? record : undefined
  }

  /** Another session references the worktree; liveOnly ignores archived sessions. */
  function anotherSessionHolds(
    session: WorktreeEnvironmentSession,
    worktreeId: string,
    liveOnly: boolean
  ): boolean {
    for (const entry of input.sessions()) {
      if (entry.id === session.id || entry.worktreeId !== worktreeId) continue
      if (!liveOnly || entry.archived !== true) return true
    }
    return false
  }

  function owned(session: WorktreeEnvironmentSession): WorktreeRecord | undefined {
    const record = worktreeOf(session)
    return record && !anotherSessionHolds(session, record.id, false) ? record : undefined
  }

  const savedToOf = (record: WorktreeRecord) => join(input.handoffDir, record.id)

  async function status(record: WorktreeRecord) {
    const result = await input.git(
      ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'],
      record.canonicalRoot,
      { maxOutputBytes: LIST_MAX_BYTES }
    )
    if (result.exitCode !== 0)
      throw new Error(`the worktree's status could not be read: ${result.stderr.trim()}`)
    return result.stdout
  }

  return {
    owned,

    archive(session) {
      const record = worktreeOf(session)
      if (!record || record.archived) return
      // Another live session still works there: the worktree stays listed for it.
      if (anotherSessionHolds(session, record.id, true)) return
      input.worktrees.archiveWorktree({
        scope: input.scope,
        worktreeId: record.id,
        expectedGeneration: record.generation,
      })
    },

    restore(session) {
      const record = worktreeOf(session)
      if (!record?.archived) return
      input.worktrees.unarchiveWorktree({
        scope: input.scope,
        worktreeId: record.id,
        expectedGeneration: record.generation,
      })
    },

    async readWork(session) {
      const record = owned(session)
      if (!record) return undefined
      // A folder already gone holds nothing left to lose.
      if (!existsSync(record.canonicalRoot))
        return { uncommitted: 0, untracked: 0, savedTo: savedToOf(record) }
      return { ...countWorktreeStatus(await status(record)), savedTo: savedToOf(record) }
    },

    async remove(session) {
      const record = owned(session)
      if (!record) return undefined
      const savedTo = savedToOf(record)
      const present = existsSync(record.canonicalRoot)
      const saved = present ? await workStamp(record) : ''
      if (present) await saveWork(record, savedTo)
      const plan = await input.worktrees.planCleanup({
        scope: input.scope,
        worktreeId: record.id,
        expectedGeneration: record.generation,
        selectedSteps: ['quarantine_worktree', 'unregister_worktree', 'delete_quarantine'],
        workSaved: true,
      })
      if (plan.blockers.length > 0)
        throw new Error(
          `the worktree is kept: ${plan.blockers.map((blocker) => blocker.detail).join('; ')}`
        )
      if (present && (await workStamp(record)) !== saved)
        throw new Error(
          'its files changed while they were saved, so the worktree is kept; try again'
        )
      const result = await input.worktrees.commitCleanup({
        scope: input.scope,
        plan,
        digest: plan.digest,
      })
      if (result.state !== 'completed')
        throw new Error('the worktree could not be removed completely; it is kept for recovery')
      return { savedTo }
    },
  }

  /** The files a delete saves, each with its size and when it last changed. */
  async function workStamp(record: WorktreeRecord): Promise<string> {
    const listed = await input.git(
      ['status', '--porcelain', '--untracked-files=all', '--no-renames', '-z'],
      record.canonicalRoot,
      { maxOutputBytes: LIST_MAX_BYTES, stdout: 'bytes' }
    )
    if (listed.exitCode !== 0) throw new Error("the worktree's status could not be read")
    const prefix = Buffer.from(record.canonicalRoot + sep)
    const stamps: string[] = []
    const text = listed.stdout
    let start = 0
    while (start < text.length) {
      const nul = text.indexOf('\0', start)
      const end = nul === -1 ? text.length : nul
      if (end > start) {
        const line = text.slice(start, end)
        const suffix = Buffer.from(line.slice(3), 'latin1')
        const path = Buffer.allocUnsafe(prefix.length + suffix.length)
        prefix.copy(path, 0)
        suffix.copy(path, prefix.length)
        const stats = lstatSync(path, { bigint: true, throwIfNoEntry: false })
        stamps.push(`${line} ${stats?.size} ${stats?.mtimeNs}`)
      }
      if (nul === -1) break
      start = nul + 1
    }
    return stamps.join('\n')
  }

  /**
   * Writes the worktree's uncommitted and untracked work to `dir`. Untracked files are copied
   * before the diff is taken and neither step touches the index, so each part holds exactly its
   * own files. Any part that fails throws, and nothing is removed.
   */
  async function saveWork(record: WorktreeRecord, dir: string): Promise<void> {
    const root = record.canonicalRoot
    const stdout = await status(record)
    const work = scanWorktreeStatus(stdout, false)
    // A diff names a submodule's commit only, not the work inside it.
    const entries = await input.git(['status', '--porcelain=v2', '--ignore-submodules=none'], root)
    if (entries.exitCode !== 0 || /^[12u] \S+ S/m.test(entries.stdout))
      throw new Error('a submodule has changes that cannot be saved; the worktree is kept')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (work.untracked > 0) {
      const listed = await input.git(['ls-files', '--others', '--exclude-standard', '-z'], root, {
        maxOutputBytes: LIST_MAX_BYTES,
        stdout: 'bytes',
      })
      if (listed.exitCode !== 0)
        throw new Error("the worktree's untracked files could not be listed; it is kept")
      const paths: string[] = []
      let invalidNames: Map<number, Buffer> | undefined
      const text = listed.stdout
      let at = 0
      while (at < text.length) {
        const nul = text.indexOf('\0', at)
        const end = nul === -1 ? text.length : nul
        if (end > at) {
          const name = Buffer.from(text.slice(at, end), 'latin1')
          const path = name.toString('utf8')
          if (!isUtf8(name)) (invalidNames ??= new Map()).set(paths.length, name)
          paths.push(path)
        }
        if (nul === -1) break
        at = nul + 1
      }
      if (paths.length === 0)
        throw new Error("the worktree's untracked files could not be listed; it is kept")
      const copies = resolve(dir, 'untracked')
      for (let index = 0; index < paths.length; index += 1) {
        const path = paths[index]!
        const target = resolve(copies, path)
        // A listed path never leaves the copy folder.
        if (!target.startsWith(copies + sep))
          throw new Error("the worktree's untracked files could not be saved; it is kept")
        const invalidName = invalidNames?.get(index)
        if (invalidName) {
          copyNamedInBytes(root, invalidName, copies)
          continue
        }
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
        // A repository of its own inside the worktree is listed as its folder.
        cpSync(join(root, path), target, { recursive: true, verbatimSymlinks: true, force: true })
      }
      writeFileSync(join(dir, 'untracked.txt'), `${paths.join('\n')}\n`, { mode: 0o600 })
    }
    if (work.uncommitted > 0) {
      // Written by git itself, byte for byte and at any size: read as text, a file that is not
      // UTF-8 would be saved damaged.
      const save = async (name: string, ...from: string[]) => {
        const file = join(dir, name)
        writeFileSync(file, '', { mode: 0o600 })
        const diff = await input.git(
          ['diff', ...EXPORT_DIFF_FLAGS, '--ignore-submodules=none', `--output=${file}`, ...from],
          root
        )
        return diff.exitCode === 0 && statSync(file).size > 0
      }
      // A new branch with no commit yet has no HEAD to compare with: git's empty tree is its base.
      const head = await input.git(['rev-parse', '-q', '--verify', 'HEAD'], root)
      const base =
        head.exitCode === 0
          ? 'HEAD'
          : (await input.git(['hash-object', '-t', 'tree', '/dev/null'], root)).stdout.trim()
      // A change staged and then undone in the file has no diff against HEAD: the staged one is it.
      if (!(await save('changes.diff', base)) && !(await save('changes.diff', '--cached', base)))
        throw new Error("the worktree's uncommitted changes could not be saved; it is kept")
      // A file staged and then changed again has two versions: the diff above holds the last.
      if (stagedAndChanged(stdout) && !(await save('staged.diff', '--cached', base)))
        throw new Error("the worktree's staged changes could not be saved; it is kept")
    }
    if (work.uncommitted === 0 && work.untracked === 0)
      writeFileSync(join(dir, 'empty'), '', { mode: 0o600 })
    // The worktree is deleted next: a power cut must not leave this copy unwritten.
    await flushTree(dir)
  }
}
