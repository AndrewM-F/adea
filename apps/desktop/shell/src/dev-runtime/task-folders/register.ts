// Coordinated multi-repository task folders (adea#401). A task folder is one task over a set of
// worktrees, one per member repository of the project, under one folder that keeps the
// repositories' shared hierarchy (`apps/web`, `packages/ui`).
//
// - `dev.taskFolder.plan` validates the members against this host's registry, resolves each base
//   ref to a commit, refuses a task branch or folder that already exists, and returns the plan
//   with its digest. Nothing is created.
// - `dev.taskFolder.create` re-plans, refuses a plan that moved since the preview, and makes each
//   member's worktree through the worktree service (its locks, authorization, bootstrap and
//   journal). The task folder record is written first and updated after every member, so a crash
//   leaves a record that names what exists. A member that fails rolls the whole set back: each
//   worktree made so far is quarantined, unregistered and deleted through the cleanup executor,
//   and its task branch is deleted only while it still points at the planned base commit.
// - `dev.taskFolder.review` is the combined review: each member's change against its base.
// - `dev.taskFolder.archive` archives every member worktree (lossless, as one worktree's archive).
// - `dev.taskFolder.removePreview` / `remove` remove the set. Each member gets the cleanup
//   executor's own preflight; uncommitted, untracked or conflicted work blocks the whole removal,
//   and the commit re-observes every member, so work that appears after the preview refuses it.
//   Branches stay, with every commit on them, so unpushed commits are never lost.
//
// The task folder lives in ADEA's own `~/.adea/worktrees/.task-folders/<project>/<task>`, which
// the repositories' grants cover (Worktree location › In your home folder). A member on another
// machine cannot be named, so a task folder never spans hosts.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, realpathSync, rmdirSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

import type {
  DevCommand,
  DevError,
  DevOperation,
} from '../../../../../../packages/types/src/dev-runtime'
import { devOperationDecoders } from '../../../../../../packages/types/src/dev-runtime'
import {
  branchNameProblem,
  planTaskFolderLayout,
  segmentProblem,
  sharedHierarchyPaths,
  type TaskFolder,
  type TaskFolderMember,
  type TaskFolderMemberLifecycle,
  type TaskFolderPlan,
  type TaskFolderRemovePlan,
  type TaskFolderReview,
  type TaskFolderState,
} from '../../../../../../packages/types/src/task-folder-layout'
import { isPathInside } from '../../path-contains'
import type { ChannelAuthority } from '../channel/authority'
import { newRecordId, nowIso, sameScope, type DevScope } from '../authority'
import { createDurableJsonStore } from '../host-store'
import {
  runningBlocker,
  type CleanupPlan,
  type CleanupStepKind,
  type WorktreeRunning,
} from '../worktrees/cleanup-plan'
import { parseWorktreeList } from '../worktrees/discovery'
import { isPreparedPath } from '../worktrees/prepared-pool'
import { runGit } from '../worktrees/git-run'
import { homeWorktreesRoot } from '../worktrees/location'
import type { WorktreeRecord, WorktreeService } from '../worktrees/service'
import { devError } from '../dev-error'

const REF_READ_TIMEOUT_MS = 10_000
const REMOVE_PLAN_TTL_MS = 10 * 60_000
const TASK_FOLDERS_DIR = '.task-folders'
/** The lease the worktree service grants a new worktree's first terminal. */
const STARTUP_LEASE_OWNER = 'terminal:startup'
/** Removing a member: its folder goes; its branch and every commit on it stay. */
const REMOVE_STEPS: readonly CleanupStepKind[] = [
  'quarantine_worktree',
  'unregister_worktree',
  'delete_quarantine',
]

type StoredMember = TaskFolderPlan['members'][number] &
  Readonly<{ worktreeId?: string; generation?: number }>

type StoredTaskFolder = Readonly<{
  id: string
  scope: DevScope
  projectId: string
  taskName: string
  taskSlug: string
  branchName: string
  root: string
  state: TaskFolderState
  failure?: string
  members: readonly StoredMember[]
  version: number
  createdAt: string
  updatedAt: string
}>

function asDevError(error: unknown, fallback: string): DevError {
  const candidate = error as { code?: unknown; message?: unknown }
  if (candidate && typeof candidate.code === 'string' && typeof candidate.message === 'string')
    return devError(candidate.code as DevError['code'], candidate.message)
  return devError('invalid_state', error instanceof Error ? error.message : fallback)
}

function sha256(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

/** Where a task folder lives: ADEA's own folder in the home folder, never inside a checkout. */
function taskFolderRoot(home: string, projectId: string, slug: string): string {
  if (segmentProblem(projectId))
    throw devError('invalid_state', 'the project id cannot name a task folder')
  return path.join(homeWorktreesRoot(home), TASK_FOLDERS_DIR, projectId, slug)
}

/** Removes the now-empty folders a task folder made, deepest first; anything left stays. */
function pruneEmptyFolders(root: string): void {
  if (!existsSync(root)) return
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true }))
      if (entry.isDirectory() && !entry.isSymbolicLink()) visit(path.join(directory, entry.name))
    try {
      rmdirSync(directory)
    } catch {
      // Not empty: something the user or a tool put there stays.
    }
  }
  visit(root)
}

/** A path and, while it exists, its real path: git lists a worktree as it was added. */
function spellings(folder: string): string[] {
  try {
    const real = realpathSync(folder)
    return real === folder ? [folder] : [folder, real]
  } catch {
    return [folder]
  }
}

/**
 * Removes every git worktree registered under a task folder's root that is not a live member:
 * a prepared checkout a member's create left in `.adea-prepared` (locked), or a member whose
 * folder went but whose registration stayed. Each is unlocked and removed, so no locked
 * registration outlives its folder (adea#401); never a prune, which would forget the person's other
 * worktrees whose folder is away. Returns what stayed.
 */
async function removeLeftoverWorktrees(
  root: string,
  repoRoots: readonly string[],
  keep: readonly string[]
): Promise<string[]> {
  const roots = spellings(root)
  const kept = new Set(keep.flatMap(spellings))
  const problems: string[] = []
  for (const cwd of new Set(repoRoots)) {
    const listed = await runGit(['worktree', 'list', '--porcelain'], {
      cwd,
      timeoutMs: REF_READ_TIMEOUT_MS,
    })
    if (listed.exitCode !== 0) {
      problems.push(`${path.basename(cwd)}: its worktrees could not be listed`)
      continue
    }
    const leftovers = parseWorktreeList(listed.stdout).filter(
      (entry) =>
        roots.some((candidate) => isPathInside(candidate, entry.path)) &&
        !spellings(entry.path).some((spelling) => kept.has(spelling))
    )
    const label = (entry: string) =>
      `${path.relative(root, entry) || entry} in ${path.basename(cwd)}`
    const reported = new Set<string>()
    const options = { cwd, timeoutMs: REF_READ_TIMEOUT_MS }
    for (const entry of leftovers) {
      // Only ADEA's own prepared checkouts, or registrations whose folder is gone, are removed
      // here; any other worktree in the folder may hold someone's work, so it is only reported.
      if (!isPreparedPath(entry.path) && existsSync(entry.path)) {
        reported.add(entry.path)
        problems.push(`${label(entry.path)} is another worktree; it was left as it is`)
        continue
      }
      if (entry.locked) await runGit(['worktree', 'unlock', entry.path], options)
      const removed = await runGit(
        ['worktree', 'remove', '--force', '--force', entry.path],
        options
      )
      if (removed.exitCode !== 0 && existsSync(entry.path)) {
        reported.add(entry.path)
        problems.push(`${label(entry.path)} could not be removed`)
      }
    }
    if (leftovers.length === 0) continue
    const after = await runGit(['worktree', 'list', '--porcelain'], options)
    if (after.exitCode !== 0) continue
    for (const entry of parseWorktreeList(after.stdout))
      if (!reported.has(entry.path) && leftovers.some((leftover) => leftover.path === entry.path))
        problems.push(`${label(entry.path)} is still registered`)
  }
  return problems
}

function memberLifecycle(record: WorktreeRecord | undefined): TaskFolderMemberLifecycle {
  if (!record) return 'missing'
  switch (record.lifecycle) {
    case 'ready':
    case 'archived':
      return record.archived ? 'archived' : 'ready'
    case 'creating':
    case 'bootstrapping':
    case 'authorizing':
      return 'creating'
    case 'failed':
      return 'failed'
    case 'quarantined':
    case 'unregistered':
    case 'deleting':
    case 'cleaned':
      return 'removed'
    default:
      return 'other'
  }
}

export function registerTaskFolderRuntime(input: {
  authority: ChannelAuthority
  scope: DevScope
  dataDir: string
  worktrees: WorktreeService
  /** What still runs in a member: a task folder is not removed under it. */
  running?: (worktreeId: string) => WorktreeRunning
  /** The home folder the task folders live under; the user's own unless a test names one. */
  home?: string
  clock?: () => Date
}): { commands: readonly DevOperation[] } {
  const clock = input.clock ?? (() => new Date())
  const home = input.home ?? homedir()
  const store = createDurableJsonStore<StoredTaskFolder>({
    file: path.join(input.dataDir, 'dev-runtime', 'task-folders', 'task-folders.json'),
    schemaVersion: 1,
    label: 'task folder',
  })
  const removePlans = new Map<
    string,
    {
      digest: string
      version: number
      plans: CleanupPlan[]
      blocked: boolean
      expiresAt: number
    }
  >()
  /** One create or removal at a time per task folder root. */
  const busyRoots = new Set<string>()

  const load = (): StoredTaskFolder[] =>
    store.load().records.filter((entry) => sameScope(entry.scope, input.scope))

  function put(next: StoredTaskFolder): void {
    const all = store.load().records.filter((entry) => entry.id !== next.id)
    store.save([...all, next])
  }
  function drop(id: string): void {
    store.save(store.load().records.filter((entry) => entry.id !== id))
  }
  function find(id: string): StoredTaskFolder {
    const found = load().find((entry) => entry.id === id)
    if (!found) throw devError('not_found', 'no such task folder on this computer')
    return found
  }
  function worktreeOf(member: StoredMember): WorktreeRecord | undefined {
    if (member.worktreeId === undefined) return undefined
    try {
      return input.worktrees.getWorktree(input.scope, member.worktreeId)
    } catch {
      return undefined
    }
  }
  /** The task folder's own leftovers in its members' repositories (see removeLeftoverWorktrees). */
  function sweepLeftovers(stored: Pick<StoredTaskFolder, 'root' | 'members'>): Promise<string[]> {
    const repos = input.worktrees.listRepos(input.scope)
    const repoRoots = stored.members.flatMap((member) => {
      const repo = repos.find((entry) => entry.id === member.repoId)
      return repo ? [repo.canonicalRoot] : []
    })
    const keep = stored.members.flatMap((member) => {
      const record = worktreeOf(member)
      return record && !['removed', 'missing'].includes(memberLifecycle(record))
        ? [record.canonicalRoot]
        : []
    })
    return removeLeftoverWorktrees(stored.root, repoRoots, keep)
  }

  function view(stored: StoredTaskFolder): TaskFolder {
    const { scope: _scope, ...rest } = stored
    const members: TaskFolderMember[] = stored.members.map((member) => {
      const record = worktreeOf(member)
      const lifecycle: TaskFolderMemberLifecycle =
        member.worktreeId === undefined
          ? stored.state === 'creating'
            ? 'creating'
            : 'failed'
          : memberLifecycle(record)
      return {
        repoId: member.repoId,
        relativePath: member.relativePath,
        baseRef: member.baseRef,
        branchName: member.branchName,
        baseSha: member.baseSha,
        lifecycle,
        ...(member.worktreeId !== undefined ? { worktreeId: member.worktreeId } : {}),
        ...(record ? { generation: record.generation } : {}),
      }
    })
    return { ...rest, members }
  }

  async function plan(body: {
    projectId: string
    taskName: string
    branchName?: string
    members: ReadonlyArray<{ repoId: string; baseRef: string }>
  }): Promise<TaskFolderPlan> {
    const projectId = body.projectId
    if (body.branchName !== undefined) {
      const problem = branchNameProblem(body.branchName)
      if (problem) throw devError('invalid_state', `The branch ${body.branchName} ${problem}.`)
    }
    const repos = input.worktrees.listRepos(input.scope)
    const members = body.members.map((member) => {
      const repo = repos.find((candidate) => candidate.id === member.repoId)
      if (!repo || !repo.projectIds.includes(projectId))
        throw devError(
          'not_found',
          `repository ${member.repoId} is not in this project on this computer`
        )
      if (repo.kind !== 'git')
        throw devError('not_git_repo', `${repo.canonicalRoot} is not a git repository`)
      return { repo, baseRef: member.baseRef }
    })
    const layoutPaths = sharedHierarchyPaths(
      members.map((member) => member.repo.canonicalRoot),
      path.sep === '\\' ? '\\' : '/'
    )
    const layout = planTaskFolderLayout({
      taskName: body.taskName,
      ...(body.branchName !== undefined ? { branchName: body.branchName } : {}),
      members: members.map((member, index) => ({
        repoId: member.repo.id,
        hostId: input.scope.runtimeNodeId,
        name: path.basename(member.repo.canonicalRoot),
        projectPath: layoutPaths[index]!,
        baseRef: member.baseRef,
      })),
    })
    if (!layout.ok)
      throw devError(
        'invalid_state',
        layout.problems
          .slice(0, 5)
          .map((problem) => problem.message)
          .join(' ')
      )
    const root = taskFolderRoot(home, projectId, layout.taskSlug)
    if (existsSync(root) || load().some((entry) => entry.root === root))
      throw devError(
        'path_collision',
        `a task folder named ${layout.taskSlug} already exists; name the task differently`
      )
    const planned = []
    for (const member of layout.members) {
      const repo = members.find((candidate) => candidate.repo.id === member.repoId)!.repo
      const resolved = await runGit(
        ['rev-parse', '--verify', '--quiet', '--end-of-options', `${member.baseRef}^{commit}`],
        { cwd: repo.canonicalRoot, timeoutMs: REF_READ_TIMEOUT_MS }
      )
      const baseSha = resolved.stdout.trim()
      if (resolved.exitCode !== 0 || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(baseSha))
        throw devError('base_not_found', await baseNotFound(repo, member))
      const branch = await runGit(
        ['rev-parse', '--verify', '--quiet', `refs/heads/${member.branchName}`],
        { cwd: repo.canonicalRoot, timeoutMs: REF_READ_TIMEOUT_MS }
      )
      if (branch.exitCode === 0)
        throw devError(
          'name_collision',
          `${member.relativePath} already has a branch ${member.branchName}; name the task differently`
        )
      planned.push({ ...member, baseSha })
    }
    const result = {
      projectId,
      taskSlug: layout.taskSlug,
      root,
      members: planned,
    }
    return { ...result, digest: sha256(result) }
  }

  /** Why a base cannot be used, with the branch the repository is on as the way forward. */
  async function baseNotFound(
    repo: { canonicalRoot: string; defaultRef?: string },
    member: { baseRef: string; relativePath: string }
  ): Promise<string> {
    const current = await runGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], {
      cwd: repo.canonicalRoot,
      timeoutMs: REF_READ_TIMEOUT_MS,
    })
    const named =
      repo.defaultRef?.replace(/^refs\/heads\//, '') ||
      (current.exitCode === 0 ? current.stdout.trim() : '')
    const hint = named && named !== member.baseRef ? ` Its default branch is ${named}.` : ''
    return `${member.relativePath} has no branch or commit ${member.baseRef}.${hint}`
  }

  /**
   * A new worktree comes with the lease the service grants its first terminal. A task folder opens
   * no terminal, so the lease is released: it would otherwise hold the member against removal.
   */
  function releaseStartupLease(worktreeId: string): void {
    for (const lease of input.worktrees.leases.list(worktreeId))
      if (lease.lease.ownerId === STARTUP_LEASE_OWNER && lease.lease.state !== 'released')
        input.worktrees.leases.release({
          scope: input.scope,
          worktreeId,
          leaseId: lease.lease.id,
        })
  }

  /** A member's worktree the record does not name: its setup failed, or Adea closed during it. */
  function unnamedWorktree(root: string, member: StoredMember): string | undefined {
    const roots = spellings(root)
    return input.worktrees
      .listWorktrees({ scope: input.scope, repoId: member.repoId })
      .find(
        (record) =>
          !['quarantined', 'cleaned'].includes(record.lifecycle) &&
          record.branchRef === `refs/heads/${member.branchName}` &&
          roots.some((candidate) => isPathInside(candidate, record.canonicalRoot))
      )?.id
  }

  /** Undo one member: its worktree through the cleanup executor, then its untouched branch. */
  async function rollbackMember(member: StoredMember): Promise<string | undefined> {
    const record = worktreeOf(member)
    if (record && memberLifecycle(record) !== 'removed') {
      try {
        releaseStartupLease(record.id)
        // The worktree was made by this create moments ago: its only files are the checkout and
        // what bootstrap wrote, and its branch has no commit of its own yet.
        const cleanup = await input.worktrees.planCleanup({
          scope: input.scope,
          worktreeId: record.id,
          expectedGeneration: record.generation,
          selectedSteps: REMOVE_STEPS,
          workSaved: true,
        })
        const result = await input.worktrees.commitCleanup({
          scope: input.scope,
          plan: cleanup,
          digest: cleanup.digest,
        })
        if (result.state !== 'completed')
          return `${member.relativePath} could not be removed (${result.state})`
      } catch (error) {
        return `${member.relativePath} could not be removed: ${asDevError(error, 'cleanup failed').message}`
      }
    }
    const repo = input.worktrees.listRepos(input.scope).find((entry) => entry.id === member.repoId)
    if (!repo) return undefined
    // Deleted only while it still points at the planned base: a branch with work stays.
    const deleted = await runGit(
      ['update-ref', '-d', `refs/heads/${member.branchName}`, member.baseSha],
      { cwd: repo.canonicalRoot, timeoutMs: REF_READ_TIMEOUT_MS }
    )
    const exists = await runGit(
      ['rev-parse', '--verify', '--quiet', `refs/heads/${member.branchName}`],
      { cwd: repo.canonicalRoot, timeoutMs: REF_READ_TIMEOUT_MS }
    )
    if (deleted.exitCode !== 0 && exists.exitCode === 0)
      return `${member.relativePath} keeps its branch ${member.branchName}`
    return undefined
  }

  async function create(body: {
    projectId: string
    taskName: string
    branchName?: string
    members: ReadonlyArray<{ repoId: string; baseRef: string }>
    planDigest: string
  }): Promise<TaskFolder> {
    const planned = await plan(body)
    if (planned.digest !== body.planDigest)
      throw devError('plan_stale', 'the task folder changed since its preview; review it again')
    if (busyRoots.has(planned.root))
      throw devError('invalid_state', 'this task folder is already being made')
    busyRoots.add(planned.root)
    const now = nowIso(clock)
    let stored: StoredTaskFolder = {
      id: newRecordId(),
      scope: input.scope,
      projectId: planned.projectId,
      taskName: body.taskName,
      taskSlug: planned.taskSlug,
      branchName: planned.members[0]!.branchName,
      root: planned.root,
      state: 'creating',
      members: planned.members,
      version: 1,
      createdAt: now,
      updatedAt: now,
    }
    const save = (patch: Partial<StoredTaskFolder>): void => {
      stored = {
        ...stored,
        ...patch,
        version: stored.version + 1,
        updatedAt: nowIso(clock),
      }
      put(stored)
    }
    put(stored)
    try {
      mkdirSync(planned.root, { recursive: true, mode: 0o700 })
      for (const [index, member] of planned.members.entries()) {
        const destination = path.join(planned.root, ...member.relativePath.split('/'))
        const parent = path.dirname(destination)
        mkdirSync(parent, { recursive: true, mode: 0o700 })
        const made = await input.worktrees.createWorktree({
          scope: input.scope,
          repoId: member.repoId,
          projectId: planned.projectId,
          baseRef: member.baseSha,
          branchName: member.branchName,
          destinationName: path.basename(destination),
          worktreeBaseDir: parent,
          updateBase: false,
          // The folder is the task folder's own: no prepared checkout is left in it to refill.
          prepareNext: false,
        })
        releaseStartupLease(made.worktree.id)
        const members = stored.members.map((entry, position) =>
          position === index
            ? {
                ...entry,
                worktreeId: made.worktree.id,
                generation: made.worktree.generation,
              }
            : entry
        )
        save({ members })
        if (made.name !== path.basename(destination))
          throw devError(
            'path_collision',
            `${member.relativePath} could not use its planned folder name`
          )
      }
      save({ state: 'ready' })
      return view(stored)
    } catch (error) {
      const cause = asDevError(error, 'the task folder could not be made')
      const leftovers: string[] = []
      const members = [...stored.members]
      for (const [index, member] of [...members.entries()].toReversed()) {
        const worktreeId = member.worktreeId ?? unnamedWorktree(planned.root, member)
        const problem = await rollbackMember({
          ...member,
          ...(worktreeId ? { worktreeId } : {}),
        })
        if (problem) leftovers.push(problem)
        else {
          const { worktreeId: _id, generation: _generation, ...rest } = member
          members[index] = rest
        }
      }
      leftovers.push(...(await sweepLeftovers({ root: planned.root, members })))
      pruneEmptyFolders(planned.root)
      if (leftovers.length === 0) {
        drop(stored.id)
        throw devError(cause.code, `${cause.message} Nothing was left behind.`)
      }
      save({
        state: 'failed',
        members,
        failure: `${cause.message} Rollback left: ${leftovers.join('; ')}.`.slice(0, 2048),
      })
      throw devError(
        'rollback_failed',
        `${cause.message} The rollback could not undo everything: ${leftovers.join('; ')}.`
      )
    } finally {
      busyRoots.delete(planned.root)
    }
  }

  async function review(id: string): Promise<TaskFolderReview> {
    const stored = find(id)
    const live = stored.members.map((member) => ({
      member,
      record: worktreeOf(member),
    }))
    const readable = live.filter(
      (entry) =>
        entry.record !== undefined &&
        !['removed', 'missing', 'creating'].includes(memberLifecycle(entry.record))
    )
    const summaries =
      readable.length === 0
        ? []
        : await input.worktrees.diffSummary({
            scope: input.scope,
            worktreeIds: readable.map((entry) => entry.record!.id),
          })
    return {
      taskFolderId: stored.id,
      members: live.map(({ member, record }) => {
        const summary = record
          ? summaries.find((entry) => entry.worktreeId === record.id)
          : undefined
        return {
          repoId: member.repoId,
          relativePath: member.relativePath,
          branchName: member.branchName,
          baseRef: member.baseRef,
          ...(record ? { worktreeId: record.id, generation: record.generation } : {}),
          available: summary !== undefined,
          added: summary?.added ?? 0,
          removed: summary?.removed ?? 0,
          filesChanged: summary?.filesChanged ?? 0,
        }
      }),
    }
  }

  function requireVersion(stored: StoredTaskFolder, expectedVersion: number): void {
    if (stored.version !== expectedVersion)
      throw devError('stale_version', 'the task folder changed; refresh and try again')
    if (stored.state === 'creating')
      throw devError('invalid_state', 'the task folder is still being made')
  }

  function archive(id: string, expectedVersion: number): TaskFolder {
    const stored = find(id)
    requireVersion(stored, expectedVersion)
    const problems: string[] = []
    for (const member of stored.members) {
      const record = worktreeOf(member)
      if (!record || memberLifecycle(record) !== 'ready') continue
      try {
        input.worktrees.archiveWorktree({
          scope: input.scope,
          worktreeId: record.id,
          expectedGeneration: record.generation,
        })
      } catch (error) {
        problems.push(`${member.relativePath}: ${asDevError(error, 'archive failed').message}`)
      }
    }
    if (problems.length > 0)
      throw devError('invalid_state', `Some members were not archived. ${problems.join('; ')}`)
    const next: StoredTaskFolder = {
      ...stored,
      state: 'archived',
      version: stored.version + 1,
      updatedAt: nowIso(clock),
    }
    put(next)
    return view(next)
  }

  async function removePlan(id: string, expectedVersion: number): Promise<TaskFolderRemovePlan> {
    const stored = find(id)
    requireVersion(stored, expectedVersion)
    const plans: CleanupPlan[] = []
    const members: TaskFolderRemovePlan['members'][number][] = []
    for (const member of stored.members) {
      const record = worktreeOf(member)
      if (!record || ['removed', 'missing'].includes(memberLifecycle(record))) continue
      // The branch stays, so its push state never blocks; uncommitted, untracked or conflicted
      // work always does (checked here from the plan's own observed facts, and re-observed at
      // commit, where any change refuses the removal).
      const cleanup = await input.worktrees.planCleanup({
        scope: input.scope,
        worktreeId: record.id,
        expectedGeneration: record.generation,
        selectedSteps: REMOVE_STEPS,
        workSaved: true,
      })
      const blockers = cleanup.blockers.map((blocker) => ({
        code: blocker.code,
        detail: blocker.detail,
      }))
      if (cleanup.facts.dirty)
        blockers.push({
          code: 'dirty',
          detail: 'uncommitted changes would be lost',
        })
      if (cleanup.facts.untracked)
        blockers.push({
          code: 'dirty',
          detail: 'untracked files would be lost',
        })
      const running = runningBlocker(input.running?.(record.id))
      if (running) blockers.push({ code: 'cleanup_blocked', detail: running })
      plans.push(cleanup)
      members.push({
        repoId: member.repoId,
        relativePath: member.relativePath,
        worktreeId: record.id,
        blockers,
      })
    }
    const blocked = members.some((member) => member.blockers.length > 0)
    const digest = sha256({
      taskFolderId: stored.id,
      version: stored.version,
      members,
      plans: plans.map((entry) => entry.digest),
    })
    removePlans.set(stored.id, {
      digest,
      version: stored.version,
      plans,
      blocked,
      expiresAt: clock().getTime() + REMOVE_PLAN_TTL_MS,
    })
    return {
      taskFolderId: stored.id,
      version: stored.version,
      blocked,
      members,
      digest,
    }
  }

  async function removeCommit(id: string, planDigest: string): Promise<TaskFolder> {
    const stored = find(id)
    const pending = removePlans.get(id)
    if (
      !pending ||
      pending.digest !== planDigest ||
      pending.version !== stored.version ||
      pending.expiresAt < clock().getTime()
    )
      throw devError('plan_stale', 'the removal preview is out of date; review it again')
    if (pending.blocked)
      throw devError(
        'cleanup_blocked',
        'a member has uncommitted, untracked or conflicted work; commit, stash or remove it first'
      )
    if (busyRoots.has(stored.root))
      throw devError('invalid_state', 'this task folder is busy; try again')
    // Again: a session may have started in one while the preview was open.
    for (const cleanup of pending.plans) {
      const running = runningBlocker(input.running?.(cleanup.worktreeId))
      if (running) {
        const member = stored.members.find((entry) => entry.worktreeId === cleanup.worktreeId)
        throw devError('cleanup_blocked', `${member?.relativePath}: ${running}`)
      }
    }
    removePlans.delete(id)
    busyRoots.add(stored.root)
    try {
      const problems: string[] = []
      for (const cleanup of pending.plans) {
        const member = stored.members.find((entry) => entry.worktreeId === cleanup.worktreeId)
        try {
          const result = await input.worktrees.commitCleanup({
            scope: input.scope,
            plan: cleanup,
            digest: cleanup.digest,
          })
          if (result.state !== 'completed')
            problems.push(`${member?.relativePath ?? cleanup.worktreeId} (${result.state})`)
        } catch (error) {
          problems.push(
            `${member?.relativePath ?? cleanup.worktreeId}: ${asDevError(error, 'removal failed').message}`
          )
        }
      }
      if (problems.length > 0) {
        const next: StoredTaskFolder = {
          ...stored,
          version: stored.version + 1,
          updatedAt: nowIso(clock),
        }
        put(next)
        throw devError('cleanup_partial', `Some members were not removed. ${problems.join('; ')}`)
      }
      // Every member is gone; anything else git still has registered in the folder goes too.
      const leftovers = await sweepLeftovers(stored)
      pruneEmptyFolders(stored.root)
      if (leftovers.length > 0) {
        const next: StoredTaskFolder = {
          ...stored,
          state: 'failed',
          failure: `Removal left: ${leftovers.join('; ')}.`.slice(0, 2048),
          version: stored.version + 1,
          updatedAt: nowIso(clock),
        }
        put(next)
        throw devError(
          'cleanup_partial',
          `The worktrees were removed, but some of the folder stayed: ${leftovers.join('; ')}.`
        )
      }
      drop(stored.id)
      return view({
        ...stored,
        state: 'removed',
        version: stored.version + 1,
        updatedAt: nowIso(clock),
      })
    } finally {
      busyRoots.delete(stored.root)
    }
  }

  /** A create does not outlive its process: one still `creating` when the host starts has failed. */
  function failInterruptedCreates(): void {
    for (const stored of load()) {
      if (stored.state !== 'creating') continue
      put({
        ...stored,
        state: 'failed',
        failure: 'Adea closed while this task folder was being made.',
        members: stored.members.map((member) => {
          const worktreeId = member.worktreeId ?? unnamedWorktree(stored.root, member)
          return worktreeId ? { ...member, worktreeId } : member
        }),
        version: stored.version + 1,
        updatedAt: nowIso(clock),
      })
    }
  }
  try {
    failInterruptedCreates()
  } catch {
    // An unreadable store is reported by the operations that read it.
  }

  function decode<T>(operation: DevOperation, command: DevCommand): T {
    if (command.resource !== undefined)
      throw devError('identity_mismatch', `${operation} carries no resource binding`)
    return devOperationDecoders[operation].request(command.body) as T
  }

  const handlers: Partial<Record<DevOperation, (command: DevCommand) => Promise<unknown>>> = {
    'dev.taskFolder.plan': (command) => plan(decode('dev.taskFolder.plan', command)),
    'dev.taskFolder.create': (command) => create(decode('dev.taskFolder.create', command)),
    'dev.taskFolder.list': async (command) => {
      const body = decode<{ projectId?: string }>('dev.taskFolder.list', command)
      return {
        items: load()
          .filter((entry) => body.projectId === undefined || entry.projectId === body.projectId)
          .toSorted((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
          .map(view),
      }
    },
    'dev.taskFolder.review': (command) =>
      review(decode<{ taskFolderId: string }>('dev.taskFolder.review', command).taskFolderId),
    'dev.taskFolder.archive': async (command) => {
      const body = decode<{ taskFolderId: string; expectedVersion: number }>(
        'dev.taskFolder.archive',
        command
      )
      return archive(body.taskFolderId, body.expectedVersion)
    },
    'dev.taskFolder.removePreview': (command) => {
      const body = decode<{ taskFolderId: string; expectedVersion: number }>(
        'dev.taskFolder.removePreview',
        command
      )
      return removePlan(body.taskFolderId, body.expectedVersion)
    },
    'dev.taskFolder.remove': (command) => {
      const body = decode<{ taskFolderId: string; planDigest: string }>(
        'dev.taskFolder.remove',
        command
      )
      return removeCommit(body.taskFolderId, body.planDigest)
    },
  }

  const commands = Object.keys(handlers) as DevOperation[]
  for (const operation of commands) {
    const handler = handlers[operation]!
    input.authority.registerCommandProvider(operation, async (command) => {
      try {
        return await handler(command)
      } catch (error) {
        throw asDevError(error, 'the task folder operation failed')
      }
    })
  }
  return { commands }
}
