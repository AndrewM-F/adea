// A Worktree session's own worktree through the session's life on the archive shelf (#336 Q32).
//
// A Worktree session is given one worktree of its own, so the session and its worktree are archived,
// restored and deleted together:
// - archive: the worktree is archived with its session (lossless: folder, branch and files stay),
//   unless another live session still works in it;
// - restore: the worktree comes back with its session;
// - delete: the worktree's uncommitted changes (`changes.diff`, tracked files only) and untracked
//   files (`untracked/`, byte for byte, their paths in `untracked.txt`) are saved to ADEA's handoff
//   folder first, then the worktree folder is removed through the worktree service's cleanup. The
//   branch, with every commit on it, is never deleted here. A part that cannot be saved refuses the
//   delete and the worktree is kept.
// Reads never change the worktree's index: `git status` and `git diff HEAD` only.
// A worktree another session also uses, a checkout, or an adopted (external) worktree is left alone.
import { cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'

import { RUNTIME_SESSION_WORK_FILES_MAX } from '../../../../../../packages/types/src/dev-runtime'
import type { ExecutionMode } from '../../../../../../packages/types/src/execution-mode'
import type { DevScope } from '../authority'
import { WorktreeError } from '../worktrees/errors'
import type { WorktreeRecord, WorktreeService } from '../worktrees/service'

/** A host git command in a folder. */
type WorktreeHostGit = (
  args: readonly string[],
  cwd: string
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
    'getWorktree' | 'archiveWorktree' | 'unarchiveWorktree' | 'planCleanup' | 'commitCleanup'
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
 * The paths of `git status --porcelain` lines (a rename names its new path), the first
 * `RUNTIME_SESSION_WORK_FILES_MAX`, unquoted as git quotes them.
 */
export function porcelainPaths(lines: readonly string[]): string[] {
  return lines.slice(0, RUNTIME_SESSION_WORK_FILES_MAX).map((line) => {
    const path = line.slice(3)
    const renamed = path.includes(' -> ') ? path.slice(path.lastIndexOf(' -> ') + 4) : path
    return renamed.startsWith('"') && renamed.endsWith('"') && renamed.length > 1
      ? renamed.slice(1, -1).replace(/\\(.)/g, '$1')
      : renamed
  })
}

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
      record.canonicalRoot
    )
    if (result.exitCode !== 0)
      throw new Error(`the worktree's status could not be read: ${result.stderr.trim()}`)
    return countWorktreeStatus(result.stdout)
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
      return { ...(await status(record)), savedTo: savedToOf(record) }
    },

    async remove(session) {
      const record = owned(session)
      if (!record) return undefined
      const savedTo = savedToOf(record)
      if (existsSync(record.canonicalRoot)) await saveWork(record, savedTo)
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

  /**
   * Writes the worktree's uncommitted and untracked work to `dir`. Untracked files are copied
   * before the diff is taken and neither step touches the index, so each part holds exactly its
   * own files. Any part that fails throws, and nothing is removed.
   */
  async function saveWork(record: WorktreeRecord, dir: string): Promise<void> {
    const root = record.canonicalRoot
    const work = await status(record)
    // A diff names a submodule's commit only, not the work inside it.
    const entries = await input.git(['status', '--porcelain=v2', '--ignore-submodules=none'], root)
    if (entries.exitCode !== 0 || /^[12u] \S+ S/m.test(entries.stdout))
      throw new Error('a submodule has changes that cannot be saved; the worktree is kept')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (work.untracked > 0) {
      const listed = await input.git(['ls-files', '--others', '--exclude-standard', '-z'], root)
      const paths = listed.stdout.split('\0').filter((path) => path !== '')
      if (listed.exitCode !== 0 || paths.length === 0)
        throw new Error("the worktree's untracked files could not be listed; it is kept")
      const copies = resolve(dir, 'untracked')
      for (const path of paths) {
        const target = resolve(copies, path)
        // A listed path never leaves the copy folder.
        if (!target.startsWith(copies + sep))
          throw new Error("the worktree's untracked files could not be saved; it is kept")
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
        cpSync(join(root, path), target, { verbatimSymlinks: true, force: true })
      }
      writeFileSync(join(dir, 'untracked.txt'), `${paths.join('\n')}\n`, { mode: 0o600 })
    }
    if (work.uncommitted > 0) {
      const diff = await input.git(['diff', '--binary', '--ignore-submodules=none', 'HEAD'], root)
      if (diff.exitCode !== 0 || !diff.stdout.trim())
        throw new Error("the worktree's uncommitted changes could not be saved; it is kept")
      writeFileSync(join(dir, 'changes.diff'), diff.stdout, { mode: 0o600 })
    }
    if (work.uncommitted === 0 && work.untracked === 0)
      writeFileSync(join(dir, 'empty'), '', { mode: 0o600 })
  }
}
