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
  const bytes: Buffer[] = []
  for (const part of path.slice(1, -1).match(/\\[0-7]{3}|\\.|[^\\]+/g) ?? []) {
    if (!part.startsWith('\\')) bytes.push(Buffer.from(part))
    else if (part.length === 4) bytes.push(Buffer.from([Number.parseInt(part.slice(1), 8) & 0xff]))
    else {
      const escaped = GIT_ESCAPES[part[1]!]
      bytes.push(escaped === undefined ? Buffer.from(part.slice(1)) : Buffer.from([escaped]))
    }
  }
  return Buffer.concat(bytes).toString('utf8')
}

/**
 * The paths of `git status --porcelain` lines (a rename names its new path), the first
 * `RUNTIME_SESSION_WORK_FILES_MAX`, unquoted as git quotes them.
 */
export function porcelainPaths(lines: readonly string[]): string[] {
  return lines.slice(0, RUNTIME_SESSION_WORK_FILES_MAX).map((line) => {
    const path = line.slice(3)
    // Only a rename or copy names two paths; a name with a space or an arrow in it is quoted.
    const renamed =
      /^(?:[RC].|.[RC])/.test(line) && path.includes(' -> ')
        ? path.slice(path.lastIndexOf(' -> ') + 4)
        : path
    return unquoteGitPath(renamed)
  })
}

/** Whether `git status --porcelain` names a file that was staged and then changed again. */
export const stagedAndChanged = (stdout: string): boolean => /^[^ ?!]{2} /m.test(stdout)

/** `git status --porcelain` counts: tracked changes and untracked (not ignored) files, with the
 *  first few paths so a delete's confirm can name them. */
export function countWorktreeStatus(
  stdout: string
): Readonly<{ uncommitted: number; untracked: number; files?: readonly string[] }> {
  const lines = stdout.split(/\r?\n/).filter((line) => line.trim() !== '')
  const untracked = lines.filter((line) => line.startsWith('?? ')).length
  const files = porcelainPaths(lines)
  return { uncommitted: lines.length - untracked, untracked, ...(files.length ? { files } : {}) }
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
    if (!input.worktrees.listRepos(input.scope).some((repo) => repo.id === record.repoId))
      return undefined
    return record
  }

  const others = (session: WorktreeEnvironmentSession, worktreeId: string) =>
    input.sessions().filter((entry) => entry.id !== session.id && entry.worktreeId === worktreeId)

  function owned(session: WorktreeEnvironmentSession): WorktreeRecord | undefined {
    const record = worktreeOf(session)
    return record && others(session, record.id).length === 0 ? record : undefined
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
      if (others(session, record.id).some((entry) => entry.archived !== true)) return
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
    const stamps = listed.stdout.split('\0').map((line) => {
      const path = Buffer.concat([
        Buffer.from(record.canonicalRoot + sep),
        Buffer.from(line.slice(3), 'latin1'),
      ])
      const stats = lstatSync(path, { bigint: true, throwIfNoEntry: false })
      return `${line} ${stats?.size} ${stats?.mtimeNs}`
    })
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
    const work = countWorktreeStatus(stdout)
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
      const names = listed.stdout.split('\0').filter((path) => path !== '')
      const paths = names.map((name) => Buffer.from(name, 'latin1').toString('utf8'))
      if (listed.exitCode !== 0 || paths.length === 0)
        throw new Error("the worktree's untracked files could not be listed; it is kept")
      const copies = resolve(dir, 'untracked')
      for (const [at, path] of paths.entries()) {
        const target = resolve(copies, path)
        // A listed path never leaves the copy folder.
        if (!target.startsWith(copies + sep))
          throw new Error("the worktree's untracked files could not be saved; it is kept")
        const name = Buffer.from(names[at]!, 'latin1')
        if (!name.equals(Buffer.from(path))) {
          copyNamedInBytes(root, name, copies)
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
