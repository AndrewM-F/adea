// M12 #397: the git worktree lifecycle service — discovery/adoption,
// create-from-updated-base, approved bootstrap, leases, merge-back, archive,
// and fail-closed complete-and-clean with retired-name enforcement.
//
// Creation pipeline (spec order): authorize canonical repo → per-repo
// mutation lock + fingerprint refresh → bounded fetch (never touching the
// primary checkout) → base resolution → collision-safe, never-reused
// name/path → argv-only `git worktree add` with toplevel/gitdir/identity
// proof → durable record BEFORE any side effect on the checkout → approved
// include copy → approved bootstrap → ready + startup terminal lease. A
// partial failure stays inspectable and retryable; rollback never deletes
// unproven data.
//
// Primary donor: Orca (https://github.com/stablyai/orca)
// `src/main/runtime/orca-runtime-create-managed-worktree.ts`,
// `src/main/worktree-removal-safety.ts`, `src/main/worktree-trash.ts`,
// `src/shared/worktree-name-suggestion.ts`,
// `src/shared/worktree/retired-name-registry.ts`, pinned revision
// 403b62a8d8fa6e896a93acc4c15405be0f0b7dc7, MIT License.
// Copyright (c) 2026 Stably AI, Inc. Muxy's WorktreeStore staged
// create→store→refresh semantics informed the lifecycle states.
import { machinePid } from '../../flatpak-host'
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'

import { isPathInside, samePath } from '../../path-contains'
import { nowIso, newRecordId, sameScope, type DevScope } from '../authority'
import { createDurableJsonStore } from '../host-store'
import type { AuthorityAudit } from '../audit'
import type { RootBookmarkAuthority } from '../roots'
import { createRepoRegistryStore, type RepoRegistryRecord } from '../repos/registry-store'
import {
  ensureManagedWorktreeBase,
  managedClonePath,
  MANAGED_WORKTREES_DIR,
  nonInteractiveTransportEnv,
  proveManagedBareRepo,
  proveManagedWorktreeRoot,
  provenManagedReposRoot,
} from '../repos/managed'
import { WorktreeError, type WorktreeErrorCode } from './errors'
import { homeWorktreesRoot } from './location'
import { mapWithConcurrency } from './concurrency'
import { GitChildKilledError, runGit, runGitChecked, gitRevParse } from './git-run'
import {
  directoryIdentity,
  identityOfPath,
  isCheckedOut,
  isDangerousCleanupPath,
  isSafeWorktreeBaseDir,
  proveWorktreeRegistration,
  checkoutMoved,
  gitRootOf,
  readRepoWorktreeAdminFingerprint,
  sameIdentity,
  type FileIdentityValue,
} from './identity'
import {
  discoverWorktrees,
  adminEntryExists,
  worktreeAdminEntryName,
  proveExternalWorktree,
} from './discovery'
import { createRepoMutationOwner, processAlive } from './mutation-owner'
import { createLeaseStore, type LeaseOwnerKind, type LeaseRecord, type LeaseView } from './leases'
import {
  addRetiredNames,
  createRetiredNameLookup,
  EMPTY_RETIRED_NAME_REGISTRY,
  selectWorktreeName,
  normalizeWorktreeName,
  type RetiredNameRegistry,
} from './retired-names'
import {
  applyIncludeCopy,
  checkIncludeCopy,
  planIncludeCopy,
  type IncludeCopyPlan,
} from './include-copy'
import {
  createBootstrapRunner,
  workflowDigest,
  type BootstrapApproval,
  type BootstrapWorkflow,
  type StepOutcome,
} from './bootstrap'
import { createMergeService, type MergeOutcome, type MergePlan } from './merge'
import { createTemplateCache, type TemplateCache } from './templates'
import { createCleanupJournal, runJournaledStep, type CleanupJournal } from './journal'
import { createTrashSweeper } from './trash'
import { createPreparedWorktreePool, isPreparedPath, type PoolRepo } from './prepared-pool'
import {
  findQuarantinedEntry,
  quarantineWorktree,
  worktreeTrashRoot,
  removeQuarantinedWorktree,
  restoreWorktreeFromTrash,
  isTrashEntryName,
} from './trash'
import {
  buildCleanupPlan,
  canonicalPlanJson,
  cleanupSelectionBlocked,
  factsChanged,
  type CleanupFacts,
  type CleanupPlan,
  type CleanupResult,
  type CleanupStepKind,
} from './cleanup-plan'
import { sha256Text } from '../sha256-text'

type WorktreeLifecycle =
  | 'discovered'
  | 'authorizing'
  | 'creating'
  | 'bootstrapping'
  | 'ready'
  | 'archived'
  | 'merging'
  | 'conflicted'
  | 'cleanup_planned'
  | 'quiescing'
  | 'teardown'
  | 'quarantined'
  | 'unregistered'
  | 'deleting'
  | 'branch_cleanup'
  | 'cleaned'
  | 'blocked'
  | 'partial'
  | 'recovery_required'
  | 'failed'

function cleanupJournalStepName(step: CleanupStepKind): string {
  if (step === 'quarantine_worktree') return 'quarantine'
  if (step === 'unregister_worktree') return 'unregister'
  if (step === 'run_teardown') return 'teardown'
  return step
}

/** The worktree service's view of one record in the single repository
 *  registry (`dev-runtime/repos/registry.json`, ADR 0011): the registry
 *  record plus the short default branch name derived from `defaultRef`. */
export type RepoRecord = RepoRegistryRecord & Readonly<{ defaultBranch?: string }>

/** `primary` is the repository's own checkout (one per git repository,
 *  created on registration); `managed` worktrees were created by Adea;
 *  `external` worktrees were adopted after gitdir proof. */
type WorktreeKind = 'primary' | 'managed' | 'external'

/** Local display titles are workspace-private and bounded. */
const WORKTREE_TITLE_MAX_LENGTH = 120
/** `dev.worktree.diffSummary` answers at most this many worktrees per call. */
const DIFF_SUMMARY_MAX_WORKTREES = 50
/** Worktrees whose `git diff` runs at once; each is its own git child. */
const DIFF_SUMMARY_CONCURRENCY = 4
const DIFF_SUMMARY_TIMEOUT_MS = 10_000
const DIFF_SUMMARY_MAX_OUTPUT_BYTES = 1024 * 1024
const GIT_HEAD_READ_TIMEOUT_MS = 10_000

export type WorktreeDiffSummary = Readonly<{
  worktreeId: string
  added: number
  removed: number
  filesChanged: number
}>

export type WorktreeRecord = Readonly<{
  id: string
  scope: DevScope
  projectId: string
  repoId: string
  kind: WorktreeKind
  /** The on-disk directory name; retired on delete, never reused. */
  name: string
  branchRef?: string
  /** Local display title (workspace-private; never leaves the device). */
  title?: string
  /** Opaque cloud task id this worktree is linked to. */
  taskId?: string
  canonicalRoot: string
  rootIdentity: FileIdentityValue
  provenance: 'adea' | 'external'
  baseRef?: string
  baseSha?: string
  headRef?: string
  headSha?: string
  lifecycle: WorktreeLifecycle
  bootstrap: {
    state: 'not_started' | 'running' | 'completed' | 'failed' | 'cancelled'
    workflowId?: string
    workflowDigest?: string
    failedStepId?: string
    outcomes?: ReadonlyArray<StepOutcome>
  }
  archived: boolean
  generation: number
  version: number
  failure?: string
  quarantine?: Readonly<{
    trashRoot: string
    entryName: string
    identity: { device: string; inode: string }
  }>
  createdAt: string
  updatedAt: string
}>

export type CreateWorktreeResult = Readonly<{
  worktree: WorktreeRecord
  name: string
  /** `skipped: 'no_primary_working_tree'` for a managed bare clone: there is
   *  no working tree to copy `.worktreeinclude` files from. `leftOut` names the
   *  secret-like files the person did not choose. */
  includeCopy?: Readonly<{
    copied: ReadonlyArray<string>
    leftOut?: ReadonlyArray<string>
    skipped?: 'no_primary_working_tree'
  }>
  bootstrapOutcomes?: ReadonlyArray<StepOutcome>
  /** The base could not be updated from `remote` (offline, unreachable, refused): the worktree
   *  started from the base as the repository had it, which may be behind the remote. */
  baseNotUpdated?: Readonly<{ remote: string }>
}>

export type CreateWorktreeInput = {
  scope: DevScope
  repoId: string
  projectId: string
  /** Required by the operation registry; may be a local or remote-tracking ref. */
  baseRef: string
  branchName?: string
  destinationName?: string
  /** Directory the worktree directory is created in. Must be covered by an
   *  active repository bookmark on this scope — or, for a managed bare clone,
   *  be exactly its owner-only `managed-worktrees/<repoId>` base. */
  worktreeBaseDir: string
  /** Update the base from the configured remote before resolving it. */
  updateBase?: boolean
  idempotencyKey?: string
  /** The secret-like `.worktreeinclude` files the person chose to copy (none: an empty list).
   *  Absent, a repository that lists any refuses the create before anything is made. */
  includeApprovals?: ReadonlyArray<string>
  /** Copy `.env` / `.env.local` into the new worktree (Settings › Source control). */
  copyEnvFiles?: boolean
  bootstrapWorkflow?: BootstrapWorkflow
  bootstrapApproval?: BootstrapApproval
  /**
   * Refill the prepared pool in this worktree's base folder for the next create (default). A
   * caller whose base folder is its own (a task folder, adea#401) turns it off: a refill there
   * would leave a locked `.adea-prepared` checkout behind in a folder the caller removes.
   */
  prepareNext?: boolean
  signal?: AbortSignal
}

export type WorktreeServiceOptions = {
  dataDir: string
  runtimeNodeId: string
  roots: RootBookmarkAuthority
  audit?: AuthorityAudit
  clock?: () => Date
  fetchTimeoutMs?: number
  /** The home folder whose `~/.adea/worktrees` is ADEA's own; the user's unless a test names one. */
  home?: string
  /** Workspace connections (ADR 0012): env for the base-update fetch child,
   *  resolved through the active workspace's git hosting binding. Absent or
   *  resolving undefined keeps the device's own git credentials. */
  resolveFetchEnv?: (input: {
    canonicalRoot: string
    remote: string
    operation: string
  }) => Promise<Record<string, string> | undefined>
  /** Destructive-cleanup adapters owned by other slices (#396/#424). When a
   *  selected step has no adapter the step fails closed. */
  stopResource?: (resource: { id: string; kind: string }) => Promise<void>
  protectedBranches?: (repo: RepoRecord) => ReadonlyArray<string>
  /** Registration cleanup. Defaults to Git removing the one worktree; the
   *  seam lets tests prove the rollback taken when Git refuses. */
  pruneRegistrations?: (repoPath: string) => Promise<{ exitCode: number; stderr: string }>
  /** Trash-sweep staleness policy (entries younger than this are kept). */
  sweepStaleAfterMs?: number
  /** Prepared worktree pool (latency hedge for New session): how many ready
   *  checkouts to keep per repository. Absent or 0 keeps the pool off. */
  preparedWorktrees?: Readonly<{ size: number; indexSettleMs?: number }>
  /** How long after a create the new checkout's index is refreshed once (`INDEX_SETTLE_MS`).
   *  Absent or 0 leaves it as git made it. */
  settleIndexMs?: number
  /** The repository's own approved worktree setup (adea#396 `.adea/actions.json`), read from the
   *  new checkout after its identity proof. Used only when the create names no workflow; absent,
   *  unapproved or turned off resolves `undefined` and nothing runs. */
  resolveBootstrap?: (input: {
    scope: DevScope
    projectId: string
    repo: Readonly<{ id: string; canonicalRoot: string; rootIdentity: FileIdentityValue }>
    worktreeRoot: string
  }) => { workflow: BootstrapWorkflow; approval: BootstrapApproval } | undefined
}

/** A worktree `git worktree add` was started for and that has no record yet. */
type CreatingWorktree = Readonly<{
  id: string
  scope: DevScope
  projectId: string
  repoId: string
  name: string
  branchRef: string
  path: string
  baseRef: string
  baseSha: string
  createdAt: string
}>

const FETCH_DEFAULT_TIMEOUT_MS = 60_000
/** A large checkout, or one whose files come through LFS, takes minutes. */
const CHECKOUT_TIMEOUT_MS = 10 * 60_000

/** What a create copies from the repository's own checkout: its include list and what was chosen. */
const includeRequest = (repo: RepoRecord, input: CreateWorktreeInput) => ({
  sourceRoot: repo.canonicalRoot,
  ...(input.includeApprovals ? { approvals: input.includeApprovals } : {}),
  ...(input.copyEnvFiles ? { copyEnvFiles: true } : {}),
})

/** A branch is a file of git's: `calm-otter` and `calm-otter/x` can't both exist. Names the one in
 *  the way, which git itself reports as `cannot lock ref`. */
async function branchFolderClash(cwd: string, branchName: string): Promise<string | undefined> {
  const parts = branchName.split('/')
  const parents = parts.slice(1).map((_, at) => `refs/heads/${parts.slice(0, at + 1).join('/')}`)
  const refs = await runGit(
    ['for-each-ref', '--format=%(refname)', `refs/heads/${branchName}/`, ...parents],
    { cwd }
  )
  return refs.stdout
    .split('\n')
    .find((ref) => ref.startsWith(`refs/heads/${branchName}/`) || parents.includes(ref))
    ?.slice('refs/heads/'.length)
}

/** The `<name>` of every `adea/<name>` branch, here and on the remotes as last fetched: made on
 *  another machine, by a teammate, or kept from a worktree removed long ago. */
async function adeaBranchNames(repoRoot: string): Promise<string[]> {
  const listed = await runGit(
    ['for-each-ref', '--format=%(refname)', 'refs/heads/adea/', 'refs/remotes/*/adea/*'],
    { cwd: repoRoot }
  )
  return listed.stdout
    .split('\n')
    .flatMap((ref) => ref.match(/^refs\/(?:heads|remotes\/[^/]+)\/adea\/([^/]+)/)?.[1] ?? [])
}

function allocateWorktreeName(input: {
  baseDir: string
  requested?: string
  retired: RetiredNameRegistry
  /** Names a registered worktree, or a branch of the repository or of a remote, already has. */
  taken: ReadonlyArray<string>
}): string {
  const isRetired = createRetiredNameLookup(input.retired)
  if (input.requested !== undefined) {
    const normalized = normalizeWorktreeName(input.requested)
    if (normalized.length < 1 || normalized.length > 64 || /[\\/]/.test(normalized)) {
      throw new WorktreeError(
        'invalid_state',
        'destination name must be 1..64 path-free characters'
      )
    }
    if (isRetired(normalized)) {
      throw new WorktreeError(
        'name_collision',
        'destination name is retired and can never be reused'
      )
    }
    if (existsSync(join(input.baseDir, normalized))) {
      throw new WorktreeError('path_collision', 'destination path already exists')
    }
    return normalized
  }
  // Live sibling names plus every retired name feed the suggester; the pool
  // degrades to suffixed tiers rather than recycling retired names.
  const usedNames = new Set<string>(input.taken)
  for (const name of input.retired.names) usedNames.add(normalizeWorktreeName(name))
  let siblings: string[] = []
  try {
    siblings = readdirSync(input.baseDir)
  } catch {
    siblings = []
  }
  for (const sibling of siblings) usedNames.add(normalizeWorktreeName(sibling))
  const name = selectWorktreeName(usedNames, Math.random, input.retired.exhaustedTiers)
  if (existsSync(join(input.baseDir, name))) {
    throw new WorktreeError('path_collision', 'generated worktree path already exists')
  }
  return name
}

function resolveBaseDir(input: { worktreeBaseDir: string; repoCanonicalRoot: string }): string {
  const baseDir = resolve(input.worktreeBaseDir)
  if (!isSafeWorktreeBaseDir(baseDir, input.repoCanonicalRoot)) {
    throw new WorktreeError('dangerous_path', 'worktree base directory is a dangerous location')
  }
  const stat = lstatSync(baseDir, { throwIfNoEntry: false })
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new WorktreeError('not_found', 'worktree base directory must be a real directory')
  }
  const real = realpathSync(baseDir)
  // Again on the real path: a project's `.adea` that is a symlink must not turn the admitted
  // `<project>/.adea/worktrees` into some other folder of the checkout.
  if (!isSafeWorktreeBaseDir(real, realpathSync(input.repoCanonicalRoot))) {
    throw new WorktreeError('dangerous_path', 'worktree base directory is a dangerous location')
  }
  return real
}

/** Index/worktree status pairs that `git status --porcelain` reports for an
 *  unmerged path (see git-status(1), "Short Format"). */
const UNMERGED_STATUS_PAIRS: ReadonlySet<string> = new Set([
  'DD',
  'AU',
  'UD',
  'UA',
  'DU',
  'AA',
  'UU',
])

/** Classify `git status --porcelain` (v1) output. Only the unmerged pairs are
 *  conflicts; any other tracked change (including a staged add or delete) is
 *  dirty, and `??` entries are untracked. */
export function parsePorcelainStatus(stdout: string): {
  dirty: boolean
  untracked: boolean
  conflicted: boolean
} {
  let dirty = false
  let untracked = false
  let conflicted = false
  for (const line of stdout.split('\n')) {
    if (line.length < 2) continue
    const pair = line.slice(0, 2)
    if (pair === '??') untracked = true
    else if (pair === '!!') continue
    else if (UNMERGED_STATUS_PAIRS.has(pair)) conflicted = true
    else dirty = true
  }
  return { dirty, untracked, conflicted }
}

/** The repository's git common dir: a bare repository is its own common dir;
 *  a checkout's is its `.git` directory. */
export function repoCommonDirFor(repo: Pick<RepoRecord, 'canonicalRoot' | 'layout'>): string {
  return repo.layout === 'bare_managed' ? repo.canonicalRoot : join(repo.canonicalRoot, '.git')
}

async function observeBranchFacts(input: {
  branch?: string
  headSha?: string
  cwd: string
}): Promise<{
  headSha?: string
  upstreamKnown: boolean
  ahead: number | null
  behind: number | null
  unpushedCommits: number | null
}> {
  let headSha = input.headSha
  let upstreamKnown = false
  let ahead: number | null = null
  let behind: number | null = null
  const branch = input.branch
  // Only measured without an upstream (`ahead` covers the upstream case);
  // null when it cannot be measured, so cleanup fails closed.
  let unpushedCommits: number | null = branch ? 0 : null
  if (!branch)
    return {
      ...(headSha !== undefined ? { headSha } : {}),
      upstreamKnown,
      ahead,
      behind,
      unpushedCommits,
    }
  const cwdRepo = { cwd: input.cwd }
  let upstream = ''
  let combinedRead = false
  if (branch.startsWith('refs/')) {
    // The branch tip and its upstream ref come from the same ref-store read. Full refnames only:
    // a short name also means a tag, a file or a folder called the same.
    const info = await runGit(
      ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(upstream)', branch],
      cwdRepo
    )
    if (info.exitCode === 0) {
      const line = info.stdout.split('\n').find((entry) => entry.startsWith(`${branch}\u0000`))
      if (line !== undefined) {
        const fields = line.split('\u0000')
        const [, objectname, upstreamRef] = fields
        if (fields.length === 3 && objectname !== undefined && objectname !== '') {
          // The branch as it is now: the record keeps the commit the worktree was made from.
          headSha = objectname
          upstream = (upstreamRef ?? '').trim()
          combinedRead = true
        }
      }
    }
  }
  if (!combinedRead) {
    // Only the complete combined row is trusted; a failed or incomplete probe falls back to the
    // prior separate reads so a stale recorded HEAD is never reported as current.
    const tip = await runGit(['rev-parse', '--verify', '--quiet', branch], cwdRepo)
    if (tip.exitCode === 0) headSha = tip.stdout.trim()
    upstream = (
      await runGit(['for-each-ref', '--format=%(upstream)', branch], cwdRepo)
    ).stdout.trim()
  }
  upstreamKnown =
    upstream !== '' &&
    (await runGit(['rev-parse', '--verify', '--quiet', upstream], cwdRepo)).exitCode === 0
  if (upstreamKnown) {
    const count = await runGit(
      ['rev-list', '--left-right', '--count', `${branch}...${upstream}`, '--'],
      cwdRepo
    )
    if (count.exitCode === 0) {
      const [left, right] = count.stdout.trim().split('\t')
      ahead = Number(left)
      behind = Number(right)
    }
  } else {
    // A branch that only points to another one keeps nothing once that one is deleted.
    const links = await runGit(
      ['for-each-ref', '--format=%(if)%(symref)%(then)%(refname:lstrip=2)%(end)', 'refs/heads'],
      cwdRepo
    )
    const skipped = [branch.replace(/^refs\/heads\//, ''), ...links.stdout.trim().split(/\n+/)]
    const unpushed = await runGit(
      [
        'rev-list',
        '--count',
        branch,
        '--not',
        '--remotes',
        ...skipped.filter((name) => name !== '').map((name) => `--exclude=${name}`),
        '--branches',
        '--',
      ],
      cwdRepo
    )
    const count = unpushed.stdout.trim()
    unpushedCommits = unpushed.exitCode === 0 && /^\d+$/.test(count) ? Number(count) : null
  }
  return {
    ...(headSha !== undefined ? { headSha } : {}),
    upstreamKnown,
    ahead,
    behind,
    unpushedCommits,
  }
}

async function observeGitFacts(input: {
  record: WorktreeRecord
  repo: RepoRecord
  protectedBranches?: ReadonlyArray<string>
}): Promise<Partial<CleanupFacts>> {
  const cwd = input.record.canonicalRoot
  const folderMissing = folderDeleted(cwd)
  // Named flags: a person's `status.showUntrackedFiles=no` or the repository's
  // `.gitmodules` must not hide files a removal deletes.
  const statusOut = folderMissing
    ? { exitCode: 0, stdout: '', stderr: '' }
    : await runGit(
        ['status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=none'],
        { cwd }
      )
  // A status git could not read (a damaged index, a refused folder) says nothing about the files.
  if (statusOut.exitCode !== 0)
    throw new WorktreeError(
      'recovery_required',
      `the worktree's changes could not be read, so it is kept: ${statusOut.stderr.trim().slice(0, 256)}`
    )
  const { dirty, untracked, conflicted } = parsePorcelainStatus(statusOut.stdout)
  const branch = input.record.branchRef
  // The status read is the one gate that must fail before anything else runs:
  // every probe below is read-only, so they overlap once it has answered.
  const launch = <T>(promise: Promise<T>): Promise<T> => {
    promise.catch(() => undefined)
    return promise
  }
  const branchFacts = launch(
    observeBranchFacts({
      ...(branch !== undefined ? { branch } : {}),
      ...(input.record.headSha !== undefined ? { headSha: input.record.headSha } : {}),
      cwd: input.repo.canonicalRoot,
    })
  )
  const entriesPromise = launch(discoverWorktrees(input.repo.canonicalRoot))
  const registration = launch(proveWorktreeRegistration(input.record.canonicalRoot))
  const detachedPromise = launch(
    folderMissing
      ? entriesPromise.then((entries) => {
          // Git still names the commit a deleted folder was at, until its registration goes.
          const listed = entries.find((entry) => samePath(entry.path, input.record.canonicalRoot))
          return listed?.head ? countDetachedCommits(input.repo.canonicalRoot, listed.head) : 0
        })
      : countDetachedCommits(cwd)
  )
  const submodulePromise = launch(
    folderMissing ? Promise.resolve([]) : listSubmoduleWork(cwd, input.record.baseSha, registration)
  )
  const hiddenPromise = launch(folderMissing ? Promise.resolve([]) : listHiddenChanges(cwd))

  const branchState = await branchFacts
  const entries = await entriesPromise
  // ADEA's own prepared checkouts (`.adea-prepared`, locked) are never a person's worktree: a
  // base directory inside the checkout must not read them as nested work (#348 Q05). Membership
  // checks come before `existsSync`: unrelated siblings must not be stat'ed.
  const nested = entries
    .map((entry) => entry.path)
    .filter(
      (path) =>
        !isPreparedPath(path) &&
        !samePath(path, input.record.canonicalRoot) &&
        isPathInside(input.record.canonicalRoot, path) &&
        existsSync(path)
    )
  const headBranch = input.record.branchRef?.replace('refs/heads/', '')
  const isDefaultBranch =
    headBranch !== undefined &&
    (headBranch === (input.repo.defaultBranch ?? 'main') ||
      headBranch === input.repo.defaultRef?.replace('refs/heads/', ''))
  const isProtectedBranch =
    headBranch !== undefined && (input.protectedBranches ?? []).includes(headBranch)
  let gitdirProven = false
  try {
    gitdirProven = (await registration) !== null
  } catch {
    gitdirProven = false
  }
  const listed = entries.find((entry) => samePath(entry.path, input.record.canonicalRoot))
  const detachedCommits = await detachedPromise
  const submoduleWork = await submodulePromise
  const hiddenChanges = await hiddenPromise
  return {
    ...(branchState.headSha !== undefined ? { headSha: branchState.headSha } : {}),
    dirty,
    untracked,
    conflicted,
    upstreamKnown: branchState.upstreamKnown,
    ahead: branchState.ahead,
    behind: branchState.behind,
    unpushedCommits: branchState.unpushedCommits,
    detachedCommits,
    isDefaultBranch,
    isProtectedBranch,
    nestedWorktrees: nested,
    gitdirProven,
    submoduleWork,
    hiddenChanges,
    locked: listed?.locked ?? false,
    folderMissing,
  }
}

/**
 * Files changed under a skip-worktree or assume-unchanged mark, which git status and git diff leave
 * out: read through a copy of the index without the marks. Null when they cannot be read.
 */
async function listHiddenChanges(cwd: string): Promise<string[] | null> {
  const script = [
    "marked() { git ls-files -v | sed -n 's/^[a-zS] //p'; }",
    'changed() { git diff --name-only --diff-filter=MT --ignore-submodules=all; }',
    'test -n "$(marked | head -n 1)" || exit 0',
    'copy=$(mktemp) && cp "$(git rev-parse --git-path index)" "$copy" || exit 1',
    'changed > "$copy.shown"',
    'marked | GIT_INDEX_FILE=$copy git update-index --no-assume-unchanged --stdin',
    'marked | GIT_INDEX_FILE=$copy git update-index --no-skip-worktree --stdin',
    'GIT_INDEX_FILE=$copy; export GIT_INDEX_FILE; changed > "$copy.all"; read=$?',
    'grep -vxF -f "$copy.shown" "$copy.all"',
    'rm -f "$copy" "$copy.shown" "$copy.all"; exit $read',
  ]
  const result = await runGit(['-c', `alias.adea-hidden=!${script.join('; ')};:`, 'adea-hidden'], {
    cwd,
  })
  if (result.exitCode !== 0) return null
  return result.stdout.split('\n').filter((path) => path !== '')
}

/**
 * The repositories inside a worktree that hold work nothing else has: submodules, and a repository
 * committed as a plain folder, which `.gitmodules` does not name. Removing the worktree removes them
 * too, and git shows none of it when `submodule.<name>.ignore` is set.
 */
async function listSubmoduleWork(
  cwd: string,
  baseSha?: string,
  registration?: Promise<Awaited<ReturnType<typeof proveWorktreeRegistration>>>
): Promise<string[] | null> {
  // Filtered by git's own shell: the whole index of a large repository is more than a child may print.
  const links = await runGit(
    [
      '-c',
      "alias.adea-links=!git -c core.quotePath=false ls-files -s | sed -n '/^160000 /p'",
      'adea-links',
    ],
    { cwd }
  )
  if (links.exitCode !== 0) return null
  const work: string[] = []
  const read = new Set<string>()
  for (const line of links.stdout.split('\n')) {
    const path = line.slice(line.indexOf('\t') + 1)
    const root = join(cwd, path)
    // One never checked out here has nothing to lose.
    if (path === '' || !existsSync(join(root, '.git'))) continue
    // The commit the base pins came from a remote, even when a shallow clone has no ref to it.
    const pin = baseSha
      ? await runGit(['rev-parse', '--verify', '--quiet', `${baseSha}:${path}`], { cwd })
      : undefined
    const pinned = pin?.exitCode === 0 ? [pin.stdout.trim()] : []
    const [changes, stashes, commits] = await Promise.all([
      runGit(['status', '--porcelain', '--untracked-files=normal'], { cwd: root }),
      runGit(['stash', 'list'], { cwd: root }),
      runGit(
        ['rev-list', '--count', 'HEAD', '--branches', '--not', '--remotes', '--tags', ...pinned],
        { cwd: root }
      ),
    ])
    // Exactly nothing, and read without an error: anything else may be work.
    if (
      [changes, stashes, commits].some((result) => result.exitCode !== 0) ||
      changes.stdout.trim() !== '' ||
      stashes.stdout.trim() !== '' ||
      commits.stdout.trim() !== '0' ||
      (await onlyTagged(root))
    ) {
      work.push(path)
      continue
    }
    const nested = await listSubmoduleWork(root)
    if (nested === null) return null
    work.push(...nested.map((inner) => `${path}/${inner}`))
    read.add((await runGit(['rev-parse', '--absolute-git-dir'], { cwd: root })).stdout.trim())
  }
  for (const path of await ignoredClones(cwd)) {
    const root = join(cwd, path)
    // One that was never cloned from anywhere (a test's scratch repository) has nowhere to push to.
    const remotes = await runGit(['remote'], { cwd: root })
    if (remotes.exitCode === 0 && remotes.stdout.trim() === '') continue
    const [changes, stashes, commits] = await Promise.all([
      runGit(['status', '--porcelain', '--untracked-files=normal'], { cwd: root }),
      runGit(['stash', 'list'], { cwd: root }),
      runGit(['rev-list', '--count', 'HEAD', '--branches', '--not', '--remotes', '--tags'], {
        cwd: root,
      }),
    ])
    if (
      changes.stdout.trim() !== '' ||
      stashes.stdout.trim() !== '' ||
      Number(commits.stdout.trim()) > 0 ||
      (await onlyTagged(root))
    )
      work.push(path)
  }
  // A submodule the checked-out branch no longer has keeps its commits here all the same.
  const gitDir = (await (registration ?? proveWorktreeRegistration(cwd)))?.gitDir
  for (const { name, dir } of gitDir ? submoduleGitDirs(join(gitDir, 'modules')) : []) {
    if (work.includes(name) || [...read].some((known) => isPathInside(known, dir))) continue
    const env = { GIT_DIR: dir, GIT_WORK_TREE: '.' }
    const commits = await runGit(['rev-list', '--count', '--all', '--not', '--remotes', '--tags'], {
      cwd: dir,
      env,
    })
    if (commits.stdout.trim() !== '0' || (await onlyTagged(dir, env))) work.push(name)
  }
  return work
}

/**
 * Whether a tag alone holds a commit made in this repository. Its history tells such a tag from one
 * that was fetched: a release is often tagged on a commit no remote branch has.
 */
async function onlyTagged(cwd: string, env?: Record<string, string>): Promise<boolean> {
  const at = env ? { cwd, env } : { cwd }
  const tagged = await runGit(['rev-list', '--tags', '--not', '--remotes', '--branches'], at)
  if (tagged.stdout.trim() === '') return false
  const commits = new Set(tagged.stdout.trim().split('\n'))
  const history = await runGit(['log', '--walk-reflogs', '--all', '--format=%H %gs'], at)
  return history.stdout
    .split('\n')
    .some(
      (line) =>
        /^\S+ (commit|cherry-pick|revert|am|rebase \(pick\))\b/.test(line) &&
        commits.has(line.slice(0, line.indexOf(' ')))
    )
}

/** How deep every ignored folder is looked through: `vendor/<host>/<owner>/<name>`. */
const IGNORED_CLONE_DEPTH = 3
/** Folders read in all; past it, only those above that depth are, so a build cache takes no minute. */
const IGNORED_FOLDERS_READ = 5_000

/** The clones in a worktree's ignored folders, which git status says nothing about. */
async function ignoredClones(cwd: string): Promise<string[]> {
  const ignored = await runGit(
    ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'],
    { cwd, maxOutputBytes: 64 * 1024 * 1024 }
  )
  if (ignored.exitCode !== 0) return []
  const clones: string[] = []
  let level = ignored.stdout
    .split('\0')
    .flatMap((path) => (path.endsWith('/') ? [path.slice(0, -1)] : []))
  let read = 0
  for (let depth = 0; level.length; depth++) {
    const below: string[] = []
    for (const path of level) {
      if (path.endsWith('node_modules')) continue
      if (depth > IGNORED_CLONE_DEPTH && read >= IGNORED_FOLDERS_READ) return clones
      read++
      const entries = await readdir(join(cwd, path), { withFileTypes: true }).catch(() => [])
      if (entries.some((entry) => entry.name === '.git' && entry.isDirectory())) clones.push(path)
      else for (const entry of entries) if (entry.isDirectory()) below.push(`${path}/${entry.name}`)
    }
    level = below
  }
  return clones
}

/** The git folders of a worktree's submodules; a name may hold slashes. */
function submoduleGitDirs(root: string, prefix = ''): { name: string; dir: string }[] {
  if (!existsSync(root)) return []
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => {
      const name = `${prefix}${entry.name}`
      const dir = join(root, entry.name)
      return existsSync(join(dir, 'HEAD'))
        ? [{ name, dir }, ...submoduleGitDirs(join(dir, 'modules'), `${name}/`)]
        : submoduleGitDirs(dir, `${name}/`)
    })
}

/** Deleted by hand. Throws when the folder that held it is missing too, outside the home folder:
 *  it may be on a drive that is not mounted, and comes back with its work. */
function folderDeleted(path: string): boolean {
  if (lstatSync(path, { throwIfNoEntry: false })) return false
  if (existsSync(dirname(path)) || isPathInside(homedir(), path)) return true
  throw new WorktreeError('not_found', `the folder that holds the worktree is missing: ${path}`)
}

/**
 * Commits only this checkout's HEAD holds: made on a detached HEAD (or part way through a rebase),
 * so no branch, tag or remote keeps them once the worktree goes. Null when it cannot be measured.
 */
async function countDetachedCommits(cwd: string, head = 'HEAD'): Promise<number | null> {
  const stranded = await runGit(
    ['rev-list', '--count', head, '--not', '--branches', '--tags', '--remotes'],
    { cwd }
  )
  if (stranded.exitCode === 0) {
    const count = stranded.stdout.trim()
    return /^\d+$/.test(count) ? Number(count) : null
  }
  // An unborn or missing head has nothing to strand; any other failure fails closed.
  return (await runGit(['rev-parse', '--verify', '--quiet', head], { cwd })).exitCode !== 0
    ? 0
    : null
}

async function currentBranchRef(worktreeRoot: string): Promise<string | undefined> {
  const result = await runGit(['symbolic-ref', '--quiet', 'HEAD'], { cwd: worktreeRoot })
  return result.exitCode === 0 ? result.stdout.trim() : undefined
}

/**
 * How long a create or a delete waits for its turn in a repository. The create before it may be
 * running the project's setup (15 minutes a step); one whose process is gone gives way at once.
 */
const MUTATION_TURN_MS = 30 * 60_000

export function createWorktreeService(options: WorktreeServiceOptions) {
  const clock = options.clock ?? (() => new Date())
  const dataDir = options.dataDir
  const runtimeNodeId = options.runtimeNodeId
  const fetchTimeoutMs = options.fetchTimeoutMs ?? FETCH_DEFAULT_TIMEOUT_MS
  const audit = options.audit

  const storesDir = join(dataDir, 'dev-runtime', 'worktrees')
  mkdirSync(storesDir, { recursive: true, mode: 0o700 })

  // The one repository registry (ADR 0011). The former worktree-private
  // `repos.json` beside the worktree stores is left unread.
  const repoRegistry = createRepoRegistryStore(dataDir)
  // Memoised: every dev.git.* and dev.files.* call resolves its worktree here. Its readers only
  // replace records (copy-on-write) and never mutate one, so the shared parse is safe.
  const worktreeStore = createDurableJsonStore<WorktreeRecord>({
    file: join(storesDir, 'worktrees.json'),
    schemaVersion: 1,
    label: 'worktree record',
    memoizeParsed: true,
  })
  /** Worktrees Git is making right now. One still here at a start is finished by it. */
  const creatingStore = createDurableJsonStore<CreatingWorktree>({
    file: join(storesDir, 'creating.json'),
    schemaVersion: 1,
    label: 'worktrees being made',
    onNewer: 'replace',
  })
  const retiredStore = createDurableJsonStore<RetiredNameRegistry & { repoCommonDirHash: string }>({
    file: join(storesDir, 'retired-names.json'),
    schemaVersion: 1,
    label: 'retired worktree names',
  })
  const fingerprintStore = createDurableJsonStore<{
    repoId: string
    fingerprint: string | null
    observedAt: string
  }>({
    file: join(storesDir, 'repo-fingerprints.json'),
    schemaVersion: 1,
    label: 'repo worktree fingerprint',
  })
  const cleanupJobStore = createDurableJsonStore<{
    jobId: string
    worktreeId: string
    state: string
    createdAt: string
    observedAt: string
    generation: number
    version: number
    /** Selected steps survive a shell restart for recovery reporting. */
    selectedSteps?: CleanupStepKind[]
  }>({
    file: join(storesDir, 'cleanup-jobs.json'),
    schemaVersion: 1,
    label: 'cleanup job',
  })

  // Approved workflows/approvals are held in memory for retry: the durable
  // store keeps only digests and state, never workflow argv.
  const pendingWorkflows = new Map<string, BootstrapWorkflow>()
  const pendingApprovals = new Map<string, BootstrapApproval>()

  const mutationOwner = createRepoMutationOwner({ dataDir, runtimeNodeId, clock })
  const leases = createLeaseStore({ dataDir, clock })
  const bootstrapRunner = createBootstrapRunner({ clock })
  const mergeService = createMergeService({ dataDir, clock })
  const templates: TemplateCache = createTemplateCache({ dataDir, clock })
  const preparedPool =
    (options.preparedWorktrees?.size ?? 0) > 0
      ? createPreparedWorktreePool({
          size: options.preparedWorktrees!.size,
          ...(options.preparedWorktrees!.indexSettleMs !== undefined
            ? { indexSettleMs: options.preparedWorktrees!.indexSettleMs }
            : {}),
          onError: (stage, repoId) => log('worktree.prepared', repoId, 'failed', { stage }),
        })
      : undefined
  const poolRepo = (repo: RepoRecord): PoolRepo => ({
    id: repo.id,
    canonicalRoot: repo.canonicalRoot,
    commonDir: repoCommonDirFor(repo),
  })
  const trashSweeper = createTrashSweeper({
    stateFile: join(storesDir, 'sweep-state.json'),
    clock,
    ...(options.sweepStaleAfterMs !== undefined ? { staleAfterMs: options.sweepStaleAfterMs } : {}),
  })

  function log(
    action: string,
    subjectId: string,
    outcome: 'granted' | 'denied' | 'revoked' | 'failed' | 'recovered',
    detail?: Record<string, string>
  ): void {
    try {
      audit?.append({ action, subjectId, outcome, ...(detail ? { detail } : {}) })
    } catch (error) {
      // What it reports is already done and saved: calling that a failure would have it done again.
      console.error(`[dev-runtime] ${action} could not be written to the audit log`, error)
    }
  }

  function loadRepos(): RepoRecord[] {
    return repoRegistry.load().map((record) => {
      const defaultBranch = record.defaultRef?.replace(/^refs\/heads\//, '')
      return defaultBranch ? { ...record, defaultBranch } : record
    })
  }

  function loadWorktrees(): WorktreeRecord[] {
    // Records persisted before `kind` existed derive it from provenance; the
    // primary checkout was never a record then.
    return worktreeStore
      .load()
      .records.map((record) =>
        record.kind !== undefined
          ? record
          : { ...record, kind: record.provenance === 'adea' ? 'managed' : 'external' }
      )
  }

  function saveWorktrees(records: WorktreeRecord[]): void {
    worktreeStore.save(records)
  }

  function findRepo(scope: DevScope, repoId: string): RepoRecord {
    const repo = loadRepos().find((entry) => entry.id === repoId)
    if (!repo || !sameScope(repo.scope, scope))
      throw new WorktreeError('not_found', 'repository not found')
    return repo
  }

  /** The layout gate every repository-mutating path runs first. A managed
   *  bare clone is admitted only after the managed proof (owner-only managed
   *  root, bare layout, `core.bare=true`, recorded identity); any other git
   *  record must still be a checkout with a `.git` directory — every other
   *  bare repository stays refused. */
  async function proveRepoLayout(repo: RepoRecord): Promise<void> {
    if (repo.layout === 'bare_managed') {
      await proveManagedBareRepo({
        dataDir,
        canonicalRoot: repo.canonicalRoot,
        repoId: repo.id,
        expectedIdentity: repo.rootIdentity,
      })
      return
    }
    if (repo.kind !== 'git') return
    const dotGit = lstatSync(join(repo.canonicalRoot, '.git'), { throwIfNoEntry: false })
    if (dotGit?.isDirectory()) return
    if (!existsSync(repo.canonicalRoot))
      throw new WorktreeError('not_found', `Project folder is missing: ${repo.canonicalRoot}`)
    throw new WorktreeError('not_git_repo', 'the project folder is no longer a git repository')
  }

  function findWorktree(scope: DevScope, worktreeId: string): WorktreeRecord {
    const record = loadWorktrees().find((entry) => entry.id === worktreeId)
    if (!record || !sameScope(record.scope, scope))
      throw new WorktreeError('not_found', 'worktree not found')
    return record
  }

  function putWorktree(record: WorktreeRecord): void {
    const all = loadWorktrees()
    const index = all.findIndex((entry) => entry.id === record.id)
    if (index >= 0) all[index] = record
    else all.push(record)
    saveWorktrees(all)
  }

  function retiredRegistryFor(repoCommonDir: string): RetiredNameRegistry {
    const key = sha256Text(repoCommonDir)
    const record = retiredStore.load().records.find((entry) => entry.repoCommonDirHash === key)
    return record
      ? { exhaustedTiers: record.exhaustedTiers, names: record.names }
      : EMPTY_RETIRED_NAME_REGISTRY
  }

  function persistRetiredRegistry(repoCommonDir: string, registry: RetiredNameRegistry): void {
    const key = sha256Text(repoCommonDir)
    const all = [...retiredStore.load().records]
    const index = all.findIndex((entry) => entry.repoCommonDirHash === key)
    const next = { ...registry, repoCommonDirHash: key }
    if (index >= 0) all[index] = next
    else all.push(next)
    retiredStore.save(all)
  }

  function retireNames(repoCommonDir: string, names: ReadonlyArray<string>): void {
    const merged = addRetiredNames(
      retiredRegistryFor(repoCommonDir),
      names.map(normalizeWorktreeName)
    )
    if (merged) persistRetiredRegistry(repoCommonDir, merged)
  }

  /** Authorize one repository root through the M10 bookmark authority and
   *  register the repository record. The bookmark must cover the repo path
   *  (be it, or an ancestor of it); bare repositories are unsupported here —
   *  the only admitted bare layout is a managed clone, which
   *  `dev.project.clone` registers without a bookmark. */
  async function registerRepo(input: {
    scope: DevScope
    projectId: string
    absolutePath: string
    bookmarkId: string
    remote?: string
    defaultRef?: string
    defaultBranch?: string
  }): Promise<RepoRecord> {
    const bookmark = options.roots.validate({ scope: input.scope, bookmarkId: input.bookmarkId })
    const canonicalRoot = realpathSync(input.absolutePath)
    if (!isPathInside(bookmark.canonicalRoot, canonicalRoot)) {
      throw new WorktreeError(
        'unauthorized_root',
        'repository path is not covered by the authorized root'
      )
    }
    const { identity } = directoryIdentity(canonicalRoot)
    const dotGit = lstatSync(join(canonicalRoot, '.git'), { throwIfNoEntry: false })
    let kind: 'git' | 'folder'
    if (dotGit?.isDirectory()) kind = 'git'
    else if (dotGit?.isFile()) {
      throw new WorktreeError(
        'not_git_repo',
        'the authorized path is a linked worktree, not a repository root'
      )
    } else {
      const head = lstatSync(join(canonicalRoot, 'HEAD'), { throwIfNoEntry: false })
      if (head) throw new WorktreeError('not_git_repo', 'bare repositories are unsupported')
      kind = 'folder'
    }

    const repos = repoRegistry.load()
    const existing = repos.find(
      (entry) => sameScope(entry.scope, input.scope) && entry.canonicalRoot === canonicalRoot
    )
    let record: RepoRegistryRecord
    if (existing) {
      const projectIds = [...new Set([...existing.projectIds, input.projectId])]
      record =
        projectIds.length === existing.projectIds.length
          ? existing
          : { ...existing, projectIds, version: existing.version + 1, updatedAt: nowIso(clock) }
      if (record !== existing) repoRegistry.upsert(record)
    } else {
      const remoteUrl =
        kind === 'git' && input.remote !== undefined
          ? await configuredRemoteUrl(canonicalRoot, input.remote)
          : undefined
      const defaultRef =
        input.defaultRef ??
        (input.defaultBranch !== undefined ? `refs/heads/${input.defaultBranch}` : undefined)
      record = {
        id: newRecordId(),
        scope: { ...input.scope },
        kind,
        lifecycle: 'ready',
        canonicalRoot,
        rootIdentity: identity,
        rootBookmarkId: input.bookmarkId,
        ...(remoteUrl !== undefined ? { remote: remoteUrl } : {}),
        ...(input.remote !== undefined ? { fetchRemote: input.remote } : {}),
        ...(defaultRef !== undefined ? { defaultRef } : {}),
        projectIds: [input.projectId],
        version: 1,
        updatedAt: nowIso(clock),
      }
      repoRegistry.upsert(record)
      log('repo.registered', record.id, 'granted', { kind })
    }
    await ensurePrimaryWorktree({ scope: input.scope, repoId: record.id })
    return findRepo(input.scope, record.id)
  }

  /** The configured URL of a named remote (local config only, no network). */
  async function configuredRemoteUrl(
    canonicalRoot: string,
    remoteName: string
  ): Promise<string | undefined> {
    const result = await runGit(['config', '--get', `remote.${remoteName}.url`], {
      cwd: canonicalRoot,
      timeoutMs: GIT_HEAD_READ_TIMEOUT_MS,
    }).catch(() => undefined)
    const url = result?.exitCode === 0 ? result.stdout.trim() : ''
    return url.length > 0 ? url : undefined
  }

  /** The checkout's current branch ref and HEAD commit from local git reads
   *  only. A detached HEAD has no branch ref; an unborn branch has no SHA. */
  async function inspectHead(root: string): Promise<{ headRef?: string; headSha?: string }> {
    if (gitRootOf(root) === undefined) return {}
    const [symbolic, sha] = await Promise.all([
      runGit(['symbolic-ref', '--quiet', 'HEAD'], {
        cwd: root,
        timeoutMs: GIT_HEAD_READ_TIMEOUT_MS,
      }).catch(() => undefined),
      runGit(['rev-parse', '--verify', '--quiet', 'HEAD'], {
        cwd: root,
        timeoutMs: GIT_HEAD_READ_TIMEOUT_MS,
      }).catch(() => undefined),
    ])
    const headRef = symbolic?.exitCode === 0 ? symbolic.stdout.trim() : ''
    const headSha = sha?.exitCode === 0 ? sha.stdout.trim() : ''
    return {
      ...(headRef.length > 0 ? { headRef } : {}),
      ...(/^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(headSha) ? { headSha } : {}),
    }
  }

  function primaryRecordFor(scope: DevScope, repoId: string): WorktreeRecord | undefined {
    return loadWorktrees().find(
      (entry) =>
        entry.kind === 'primary' &&
        entry.repoId === repoId &&
        sameScope(entry.scope, scope) &&
        entry.lifecycle !== 'cleaned'
    )
  }

  /** ADR 0011: a registered repository's own checkout is exactly one
   *  `kind: 'primary'` worktree record. Creates it on first registration and
   *  otherwise refreshes its inspected branch/HEAD. A plain folder has one too:
   *  with the branch of the repository it lies in, or with none. Managed bare
   *  clones (remote-only projects) have no primary record. */
  async function ensurePrimaryWorktree(input: {
    scope: DevScope
    repoId: string
  }): Promise<WorktreeRecord | undefined> {
    const repo = findRepo(input.scope, input.repoId)
    if (repo.layout === 'bare_managed') return undefined
    const existing = primaryRecordFor(input.scope, repo.id)
    if (existing) return refreshPrimaryHead(existing, repo)
    const { path, identity } = directoryIdentity(repo.canonicalRoot)
    const head = await inspectHead(path)
    // Two starts on a new project ask at once: the second gets the record the first just made.
    const made = primaryRecordFor(input.scope, repo.id)
    if (made) return made
    const record: WorktreeRecord = {
      id: newRecordId(),
      scope: { ...input.scope },
      kind: 'primary',
      projectId: repo.projectIds[0] ?? '',
      repoId: repo.id,
      name: basename(path),
      ...(head.headRef !== undefined ? { branchRef: head.headRef, headRef: head.headRef } : {}),
      ...(head.headSha !== undefined ? { headSha: head.headSha } : {}),
      canonicalRoot: path,
      rootIdentity: identity,
      // The primary checkout was not created by Adea: every ownership-gated
      // path (merge-back, cleanup) treats it as external.
      provenance: 'external',
      lifecycle: 'ready',
      bootstrap: { state: 'not_started' },
      archived: false,
      generation: 1,
      version: 1,
      createdAt: nowIso(clock),
      updatedAt: nowIso(clock),
    }
    putWorktree(record)
    log('worktree.primary_registered', record.id, 'granted', { kind: 'primary' })
    return record
  }

  /** Re-inspect the primary checkout's branch/HEAD; persists (version + 1,
   *  generation unchanged) only when the observed facts moved. */
  async function refreshPrimaryHead(
    known: WorktreeRecord,
    repo: RepoRecord
  ): Promise<WorktreeRecord> {
    if (known.kind !== 'primary') return known
    if (!existsSync(known.canonicalRoot)) return known
    const head = await inspectHead(known.canonicalRoot)
    // A rename or archive may have landed while git ran: only the HEAD facts are this call's own.
    const record = loadWorktrees().find((entry) => entry.id === known.id) ?? known
    // Every checkout has a branch or a commit; neither means git did not answer, unless the folder
    // has no Git at all.
    const observed =
      head.headRef !== undefined ||
      head.headSha !== undefined ||
      (repo.kind === 'folder' && gitRootOf(record.canonicalRoot) === undefined)
    // A folder replaced at the same path (cloned again, restored) and authorized again: the record
    // follows the repository's identity, or files and actions refuse the checkout for good.
    const replaced =
      !sameIdentity(record.rootIdentity, repo.rootIdentity) &&
      sameIdentity(identityOfPath(record.canonicalRoot), repo.rootIdentity)
    if (
      !replaced &&
      (!observed || (head.headRef === record.headRef && head.headSha === record.headSha))
    )
      return record
    // A detached or unborn HEAD clears the stale fact (undefined is not
    // persisted by the JSON store).
    const next: WorktreeRecord = {
      ...record,
      branchRef: head.headRef,
      headRef: head.headRef,
      headSha: head.headSha,
      ...(replaced ? { rootIdentity: repo.rootIdentity, generation: record.generation + 1 } : {}),
      version: record.version + 1,
      updatedAt: nowIso(clock),
    }
    putWorktree(next)
    return next
  }

  let following: Promise<void> | undefined
  /** Brings every primary checkout's branch up to date before it is listed: nothing reports a
   *  `git checkout` made in a terminal. Git only runs for a checkout whose HEAD file moved. */
  function followCheckouts(): Promise<void> {
    following ??= (async () => {
      const repos = new Map(loadRepos().map((repo) => [repo.id, repo]))
      await Promise.all(
        loadWorktrees().map(async (record) => {
          if (record.kind !== 'primary' || record.lifecycle !== 'ready') return
          const repo = repos.get(record.repoId)
          if (!repo) return
          const gitRoot = gitRootOf(record.canonicalRoot)
          const moved =
            gitRoot === undefined
              ? repo.kind === 'folder' && Boolean(record.headRef ?? record.headSha)
              : await checkoutMoved(gitRoot, record)
          if (moved) await refreshPrimaryHead(record, repo)
        })
      )
    })()
      .catch(() => undefined)
      .finally(() => {
        following = undefined
      })
    return following
  }

  /** Fingerprint-gated refresh: rediscover only when the git admin state
   *  changed. No polling, no subprocess storm; a null fingerprint (unreadable)
   *  always triggers one explicit rescan and is surfaced as degraded. */
  async function refreshRepo(input: {
    scope: DevScope
    repoId: string
  }): Promise<{ changed: boolean; degraded: boolean }> {
    const repo = findRepo(input.scope, input.repoId)
    if (repo.kind !== 'git') return { changed: false, degraded: false }
    const fingerprint = await readRepoWorktreeAdminFingerprint(repo.canonicalRoot)
    const all = fingerprintStore.load().records
    const prior = all.find((entry) => entry.repoId === repo.id)
    const unchanged =
      prior !== undefined && fingerprint !== null && prior.fingerprint === fingerprint
    if (unchanged) return { changed: false, degraded: false }
    const next = all.filter((entry) => entry.repoId !== repo.id)
    next.push({ repoId: repo.id, fingerprint, observedAt: nowIso(clock) })
    fingerprintStore.save(next)
    // `changed` reports the admin-state delta the caller may need to rescan
    // for; host-record reconciliation runs underneath.
    let changed = false
    if (fingerprint !== null) {
      changed = prior === undefined || prior.fingerprint !== fingerprint
      await syncDiscovered(repo)
    }
    return { changed, degraded: fingerprint === null }
  }

  /** Reconcile host records with `git worktree list` truth: a checkout that
   *  disappeared behind our back becomes recovery_required, never silently
   *  cleaned. */
  async function syncDiscovered(repo: RepoRecord): Promise<number> {
    const entries = await discoverWorktrees(repo.canonicalRoot)
    const paths = new Set(entries.map((entry) => entry.path))
    const records = loadWorktrees()
    let changed = 0
    for (const record of records) {
      if (record.repoId !== repo.id) continue
      if (record.lifecycle === 'cleaned' || record.lifecycle === 'quarantined') continue
      if (!paths.has(record.canonicalRoot) && !existsSync(record.canonicalRoot)) {
        if (record.lifecycle !== 'recovery_required' && record.lifecycle !== 'failed') {
          const index = records.indexOf(record)
          records[index] = {
            ...record,
            lifecycle: 'recovery_required',
            generation: record.generation + 1,
            version: record.version + 1,
            updatedAt: nowIso(clock),
          }
          changed += 1
        }
      }
    }
    if (changed > 0) saveWorktrees(records)
    // The primary checkout's branch/HEAD move with the admin fingerprint
    // (it stamps the main HEAD), so the same gated pass refreshes it.
    const primary = primaryRecordFor(repo.scope, repo.id)
    if (primary && primary.lifecycle === 'ready') await refreshPrimaryHead(primary, repo)
    return changed
  }

  function listWorktrees(input: {
    scope: DevScope
    projectId?: string
    repoId?: string
    archived?: boolean
  }): WorktreeRecord[] {
    return loadWorktrees().filter(
      (entry) =>
        sameScope(entry.scope, input.scope) &&
        (input.projectId === undefined || entry.projectId === input.projectId) &&
        (input.repoId === undefined || entry.repoId === input.repoId) &&
        (input.archived === undefined || entry.archived === input.archived) &&
        // A deleted worktree keeps its record, but it is not one of the live ones.
        (input.archived !== false ||
          (entry.lifecycle !== 'cleaned' && entry.lifecycle !== 'quarantined'))
    )
  }

  /** Every registered checkout and project folder on this machine, whichever
   * workspace or account registered it: nothing machine-wide may treat one as
   * nobody's. */
  function registeredRoots(): string[] {
    return [...new Set([...loadRepos(), ...loadWorktrees()].map((entry) => entry.canonicalRoot))]
  }

  function assertBaseDirAuthorized(scope: DevScope, baseDir: string): void {
    // The base directory must be covered by an active authorized root (a repository or a plain
    // folder the owner authorized): its canonical root must be an ancestor of (or equal to) the
    // base dir.
    const canonicalBase = realpathSync(baseDir)
    const covering = options.roots.listAll(scope).find((entry) => {
      if (entry.state !== 'active') return false
      return isPathInside(entry.canonicalRoot, canonicalBase)
    })
    if (!covering) {
      throw new WorktreeError(
        'unauthorized_root',
        'worktree base directory is not covered by an authorized root'
      )
    }
    options.roots.validate({ scope, bookmarkId: covering.id })
  }

  /** Create a managed worktree from an updated base. Serialized per repo
   *  common dir across processes; deduplicated by idempotency key. */
  async function createWorktree(input: CreateWorktreeInput): Promise<CreateWorktreeResult> {
    await interruptedCreates
    const repo = findRepo(input.scope, input.repoId)
    if (repo.kind !== 'git') {
      // A folder workspace is a registration, not a filesystem create.
      throw new WorktreeError(
        'invalid_state',
        'This folder is not a Git repository of its own, so it has no worktrees.'
      )
    }
    return mutationOwner.withMutation(
      {
        repoCommonDir: repo.canonicalRoot,
        operation: 'worktree-create',
        idempotencyKey: input.idempotencyKey,
        timeoutMs: MUTATION_TURN_MS,
        signal: input.signal,
      },
      () => createWorktreeLocked(input, repo)
    )
  }

  /** The base directory a create would use for `repo`, authorized exactly as
   *  the create authorizes it. */
  function authorizedBaseDir(scope: DevScope, repo: RepoRecord, worktreeBaseDir: string): string {
    const baseDir = resolveBaseDir({ worktreeBaseDir, repoCanonicalRoot: repo.canonicalRoot })
    if (repo.layout === 'bare_managed') {
      // No user bookmark sits above a managed clone: its worktrees live only
      // under its own owner-only managed base.
      if (baseDir !== ensureManagedWorktreeBase(dataDir, repo.id)) {
        throw new WorktreeError(
          'unauthorized_root',
          'a managed clone creates worktrees only under its managed worktree root'
        )
      }
    } else if (baseDir === appOwnedBaseFor(repo) || inHomeWorktrees(baseDir)) {
      // No authorized folder sits above the repository (it was added on its own): its worktrees
      // live in Adea's own owner-only folder, the way Orca and T3 Code keep theirs. The repository
      // itself must still be under an active authorized root.
      assertBaseDirAuthorized(scope, repo.canonicalRoot)
    } else {
      assertBaseDirAuthorized(scope, baseDir)
    }
    return baseDir
  }

  /** A scoped proof for the Files runtime; no client path is accepted. */
  function managedSourceAuthorityRoot(scope: DevScope, worktreeId: string): string | undefined {
    const tree = findWorktree(scope, worktreeId)
    if (
      tree.kind !== 'managed' ||
      tree.provenance !== 'adea' ||
      tree.archived ||
      tree.lifecycle !== 'ready'
    )
      return undefined
    try {
      const repo = findRepo(scope, tree.repoId)
      const currentRepo = directoryIdentity(repo.canonicalRoot)
      if (
        currentRepo.path !== repo.canonicalRoot ||
        !sameIdentity(currentRepo.identity, repo.rootIdentity)
      )
        return undefined
      if (repo.layout === 'bare_managed') {
        if (currentRepo.path !== managedClonePath(provenManagedReposRoot(dataDir), repo.id))
          return undefined
      } else {
        assertBaseDirAuthorized(scope, currentRepo.path)
      }
      proveManagedWorktreeRoot({
        dataDir,
        repoId: repo.id,
        name: tree.name,
        canonicalRoot: tree.canonicalRoot,
        rootIdentity: tree.rootIdentity,
      })
      return realpathSync(join(dataDir, 'dev-runtime'))
    } catch {
      // Projects in separately authorized user folders use the ordinary policy.
      // A failed proof never relaxes the app-data protection.
      return undefined
    }
  }

  /** The app-owned worktree base of a repository, when it exists already (never created here). */
  /** Worktree location › In your home folder: `~/.adea/worktrees` is ADEA's own, like the
   *  app-owned base, so the repository's grant covers it. */
  function inHomeWorktrees(baseDir: string): boolean {
    try {
      return isPathInside(realpathSync(homeWorktreesRoot(options.home)), baseDir)
    } catch {
      return false
    }
  }

  function appOwnedBaseFor(repo: RepoRecord): string | undefined {
    try {
      return realpathSync(join(dataDir, MANAGED_WORKTREES_DIR, repo.id))
    } catch {
      return undefined
    }
  }

  /** Prepare a checkout ahead of the next create (best effort, idempotent):
   *  the refill runs in the background at the repository's default base. */
  async function prepareWorktrees(input: {
    scope: DevScope
    repoId: string
    worktreeBaseDir: string
  }): Promise<{ scheduled: boolean }> {
    if (!preparedPool) return { scheduled: false }
    const repo = findRepo(input.scope, input.repoId)
    if (repo.kind !== 'git') return { scheduled: false }
    await proveRepoLayout(repo)
    const baseDir = authorizedBaseDir(input.scope, repo, input.worktreeBaseDir)
    preparedPool.schedule({
      repo: poolRepo(repo),
      baseDir,
      baseSha: () => gitRevParse(repo.canonicalRoot, repo.defaultRef ?? 'HEAD'),
    })
    return { scheduled: true }
  }

  /** Remove every prepared checkout of a repository (project unbound, record
   *  removed). Never touches a user worktree: only Adea-locked entries in an
   *  `.adea-prepared` folder go. */
  async function discardPreparedWorktrees(
    repo: Pick<RepoRecord, 'id' | 'canonicalRoot' | 'layout'>
  ): Promise<number> {
    if (!preparedPool) return 0
    return preparedPool.discardAll({
      id: repo.id,
      canonicalRoot: repo.canonicalRoot,
      commonDir: repoCommonDirFor(repo),
    })
  }

  /** Remove a repository's stale prepared registrations (folder gone, still locked): run when
   *  the host starts. Never touches a user worktree. */
  async function sweepPreparedWorktrees(
    repo: Pick<RepoRecord, 'id' | 'canonicalRoot' | 'layout'>
  ): Promise<void> {
    if (!preparedPool) return
    await preparedPool.sweep({
      id: repo.id,
      canonicalRoot: repo.canonicalRoot,
      commonDir: repoCommonDirFor(repo),
    })
  }

  async function createWorktreeLocked(
    input: CreateWorktreeInput,
    repo: RepoRecord
  ): Promise<CreateWorktreeResult> {
    // 1. Authorize the canonical repo/common dir.
    await proveRepoLayout(repo)
    const repoIdentity = directoryIdentity(repo.canonicalRoot)
    if (!sameIdentity(repoIdentity.identity, repo.rootIdentity)) {
      throw new WorktreeError('identity_mismatch', 'repository root identity changed')
    }
    // 2. Refresh the worktree-admin fingerprint under the mutation lock.
    await refreshRepo({ scope: input.scope, repoId: repo.id })

    // 3. Update the base from the selected remote (bounded). Never mutates or
    //    resets the primary checkout: `git fetch` writes only remote-tracking
    //    refs under the common dir.
    let baseFetchFailed: string | undefined
    if (input.updateBase !== false && repo.fetchRemote) {
      let fetchEnv: Record<string, string> | undefined
      try {
        fetchEnv = await options.resolveFetchEnv?.({
          canonicalRoot: repo.canonicalRoot,
          remote: repo.fetchRemote,
          operation: 'dev.worktree.create',
        })
      } catch (error) {
        // A bound connection that cannot be used fails closed: never a
        // silent fall back to the device's own credentials.
        log('worktree.base_fetch', repo.id, 'failed', { code: 'auth_required' })
        throw new WorktreeError(
          'auth_required',
          (error as { message?: string }).message ?? 'the workspace git connection cannot be used'
        )
      }
      try {
        await runGitChecked(['fetch', repo.fetchRemote, '--prune'], {
          cwd: repo.canonicalRoot,
          timeoutMs: fetchTimeoutMs,
          signal: input.signal,
          // A managed clone's network children never prompt (batch SSH); a
          // bound workspace connection adds its credential environment.
          ...(repo.layout === 'bare_managed' || fetchEnv
            ? {
                env: {
                  ...(repo.layout === 'bare_managed' ? nonInteractiveTransportEnv() : {}),
                  ...fetchEnv,
                },
              }
            : {}),
        })
      } catch (error) {
        // A cancelled create stays cancelled. Any other failure (offline, a dead or unreachable
        // forge, a timeout, a refused credential) never blocks the worktree: it starts from the
        // base as this repository already has it, and the result says the base may be behind
        // (adea#343). Local-first: a remote is an update, not a prerequisite.
        input.signal?.throwIfAborted()
        const code: WorktreeErrorCode =
          error instanceof WorktreeError && error.code === 'auth_required'
            ? 'auth_required'
            : 'remote_unavailable'
        log('worktree.base_fetch', repo.id, 'failed', { code, fallback: 'local_base' })
        baseFetchFailed = repo.fetchRemote
      }
    }

    // 4. Resolve the base; allocate a collision-safe, never-reused name/path.
    const baseSha = await gitRevParse(repo.canonicalRoot, input.baseRef)
      .catch((error: unknown) => {
        // A remote-tracking base the failed fetch never brought (`origin/main` in a repository
        // that has not reached origin yet) starts from the local branch of the same name.
        const prefix = baseFetchFailed ? `${baseFetchFailed}/` : undefined
        if (prefix && input.baseRef.startsWith(prefix))
          return gitRevParse(repo.canonicalRoot, input.baseRef.slice(prefix.length))
        throw error
      })
      .catch(async () => {
        const head = await inspectHead(repo.canonicalRoot)
        throw new WorktreeError(
          'base_not_found',
          head.headRef !== undefined && head.headSha === undefined
            ? 'the repository has no commits yet. Make a first commit, or start a Local session'
            : `base ref not found: ${input.baseRef}`
        )
      })

    const baseDir = authorizedBaseDir(input.scope, repo, input.worktreeBaseDir)
    const retired = retiredRegistryFor(repo.canonicalRoot)
    // Git keeps a worktree registered while its folder is away. Made again at that path, it loses
    // the commit it was at and the folder can never be put back.
    const registered = (await discoverWorktrees(repo.canonicalRoot)).map((entry) => entry.path)
    const name = allocateWorktreeName({
      baseDir,
      requested: input.destinationName,
      retired,
      taken: [
        ...registered.map((path) => basename(path)),
        ...(input.branchName ? [] : await adeaBranchNames(repo.canonicalRoot)),
      ],
    })
    // `refs/heads/x` names the branch x: passed on, git would make refs/heads/refs/heads/x.
    const branchName = (input.branchName ?? `adea/${name}`).replace(/^refs\/heads\//, '')
    // Said here in one line: `git worktree add` reads a leading dash as options and answers with its
    // whole usage text.
    const checked = await runGit(['check-ref-format', '--branch', branchName], {
      cwd: repo.canonicalRoot,
    })
    if (checked.exitCode !== 0 || checked.stdout.trim() !== branchName)
      throw new WorktreeError('invalid_state', `git does not allow the branch name "${branchName}"`)
    const branchRef = `refs/heads/${branchName}`
    const branchExists =
      (await runGit(['rev-parse', '--verify', '--quiet', branchRef], { cwd: repo.canonicalRoot }))
        .exitCode === 0
    if (branchExists) {
      throw new WorktreeError('name_collision', `branch already exists: ${branchName}`)
    }
    const clash = await branchFolderClash(repo.canonicalRoot, branchName)
    if (clash !== undefined)
      throw new WorktreeError(
        'name_collision',
        `git can't keep a branch "${branchName}" beside the branch "${clash}". Choose another name`
      )

    const worktreePath = join(baseDir, name)
    if (lstatSync(worktreePath, { throwIfNoEntry: false })) {
      throw new WorktreeError('path_collision', `worktree path already exists: ${name}`)
    }
    if (registered.some((path) => samePath(path, worktreePath))) {
      throw new WorktreeError(
        'path_collision',
        `"${name}" is still a worktree in git, but its folder is missing. Use another name, or run \`git worktree remove\` on it first.`
      )
    }

    // The include copy's refusals come before the worktree, so none leaves a half-made one.
    if (repo.layout !== 'bare_managed')
      await checkIncludeCopy({ ...includeRequest(repo, input), baseSha })

    // 5. Create the worktree with argv only, then prove toplevel/gitdir/identity.
    //    A prepared checkout, when one is ready, is moved into place instead;
    //    any miss runs the plain `git worktree add` exactly as before.
    const creating: CreatingWorktree = {
      id: newRecordId(),
      scope: { ...input.scope },
      projectId: input.projectId,
      repoId: repo.id,
      name,
      branchRef,
      path: worktreePath,
      baseRef: input.baseRef,
      baseSha,
      createdAt: nowIso(clock),
    }
    creatingStore.save([...creatingStore.load().records, creating])
    try {
      return await makeWorktree(input, repo, creating, baseDir, baseFetchFailed)
    } finally {
      doneCreating(creating.id)
    }
  }

  function doneCreating(id: string): void {
    try {
      creatingStore.save(creatingStore.load().records.filter((entry) => entry.id !== id))
    } catch {
      // The next start finds the worktree recorded, or not there, and drops the entry.
    }
  }

  async function makeWorktree(
    input: CreateWorktreeInput,
    repo: RepoRecord,
    creating: CreatingWorktree,
    baseDir: string,
    baseFetchFailed: string | undefined
  ): Promise<CreateWorktreeResult> {
    const { name, branchRef, baseSha, path: worktreePath } = creating
    const branchName = branchRef.slice('refs/heads/'.length)
    const claimed = preparedPool
      ? await preparedPool.claim({
          repo: poolRepo(repo),
          baseDir,
          worktreePath,
          branchName,
          baseSha,
          ...(input.signal ? { signal: input.signal } : {}),
        })
      : false
    if (!claimed) {
      try {
        await runGitChecked(['worktree', 'add', '-b', branchName, worktreePath, baseSha], {
          cwd: repo.canonicalRoot,
          timeoutMs: CHECKOUT_TIMEOUT_MS,
          signal: input.signal,
        })
      } catch (error) {
        // A failing post-checkout hook (git-lfs or husky not installed) fails the command, but
        // git runs it last and keeps the finished worktree.
        const made =
          !(error instanceof GitChildKilledError) &&
          (await isCheckedOut(worktreePath, branchRef, baseSha))
        if (!made) {
          await discardFailedAdd(repo, { worktreePath, branchRef, baseSha }, error)
          throw error
        }
        log('worktree.post_checkout_hook', repo.id, 'failed')
      }
    }
    const canonicalWorktree = realpathSync(worktreePath)
    const toplevel = (
      await runGitChecked(['rev-parse', '--show-toplevel'], { cwd: canonicalWorktree })
    ).stdout.trim()
    if (realpathSync(toplevel) !== canonicalWorktree) {
      throw new WorktreeError(
        'gitdir_unproven',
        'created worktree toplevel does not match the requested path'
      )
    }
    const registration = await proveWorktreeRegistration(canonicalWorktree)
    if (!registration) {
      throw new WorktreeError(
        'gitdir_unproven',
        'created worktree gitdir backlink could not be proven'
      )
    }
    const created = directoryIdentity(canonicalWorktree)
    // An explicit workflow wins; otherwise the repository's own approved worktree setup, read
    // from this checkout (the base it was made from), never from the primary checkout.
    const resolvedBootstrap = input.bootstrapWorkflow
      ? undefined
      : approvedSetup(repo, {
          scope: input.scope,
          projectId: input.projectId,
          canonicalRoot: created.path,
        })
    const bootstrapWorkflow = input.bootstrapWorkflow ?? resolvedBootstrap?.workflow
    const bootstrapApproval = input.bootstrapWorkflow
      ? input.bootstrapApproval
      : resolvedBootstrap?.approval

    // Persist the lifecycle fact before any subsequent side effect.
    const record: WorktreeRecord = {
      id: newRecordId(),
      scope: { ...input.scope },
      kind: 'managed',
      projectId: input.projectId,
      repoId: repo.id,
      name,
      branchRef,
      canonicalRoot: created.path,
      rootIdentity: created.identity,
      provenance: 'adea',
      baseRef: input.baseRef,
      baseSha,
      headRef: branchRef,
      headSha: baseSha,
      lifecycle: bootstrapWorkflow ? 'bootstrapping' : 'ready',
      bootstrap: bootstrapWorkflow
        ? {
            state: 'running',
            workflowId: bootstrapWorkflow.id,
            workflowDigest: workflowDigest(bootstrapWorkflow),
          }
        : { state: 'not_started' },
      archived: false,
      generation: 1,
      version: 1,
      createdAt: nowIso(clock),
      updatedAt: nowIso(clock),
    }
    putWorktree(record)
    if (bootstrapWorkflow && bootstrapApproval) {
      pendingWorkflows.set(record.id, bootstrapWorkflow)
      pendingApprovals.set(record.id, bootstrapApproval)
    }

    // 6. Approved include copy (CoW clones; approved items only). A managed
    //    bare clone has no primary working tree to copy from: the step is
    //    reported as skipped, never satisfied from the bare admin dir.
    let includeCopy: CreateWorktreeResult['includeCopy']
    try {
      if (repo.layout === 'bare_managed') {
        includeCopy = { copied: [], skipped: 'no_primary_working_tree' }
        log('worktree.include_copy', record.id, 'granted', { skipped: 'no_primary_working_tree' })
      } else {
        const plan = await planIncludeCopy({
          ...includeRequest(repo, input),
          destinationRoot: created.path,
        })
        if ('ran' in plan) {
          includeCopy = undefined
        } else {
          const applied = await applyIncludeCopy({
            plan: plan as IncludeCopyPlan,
            digest: (plan as IncludeCopyPlan).digest,
            signal: input.signal,
          })
          const leftOut = applied.excluded
            .filter((entry) => entry.reason === 'not_approved')
            .map((entry) => entry.relativePath)
          includeCopy = {
            copied: [...applied.copied],
            ...(leftOut.length > 0 ? { leftOut } : {}),
          }
        }
      }
    } catch (error) {
      // The worktree exists and stays inspectable; the failure is recorded and
      // nothing is deleted (rollback never deletes unproven data).
      putWorktree({
        ...record,
        lifecycle: 'failed',
        failure: `include copy failed: ${(error as Error).message}`,
        version: record.version + 1,
      })
      log('worktree.include_copy', record.id, 'failed')
      throw error
    }

    // 7. Approved bootstrap (argv-only), bound to the canonical root.
    let bootstrapOutcomes: StepOutcome[] | undefined
    if (bootstrapWorkflow) {
      try {
        bootstrapOutcomes = await bootstrapRunner.run({
          worktreeRoot: created.path,
          worktreeIdentity: created.identity,
          workflow: bootstrapWorkflow,
          approval: bootstrapApproval,
          scope: input.scope,
          canonicalRepoRoot: repo.canonicalRoot,
          signal: input.signal,
        })
      } catch (error) {
        putWorktree({
          ...record,
          lifecycle: 'failed',
          bootstrap: {
            state: 'failed',
            workflowId: bootstrapWorkflow.id,
            workflowDigest: workflowDigest(bootstrapWorkflow),
          },
          failure: `bootstrap failed: ${(error as Error).message}`,
          version: record.version + 1,
        })
        log('worktree.bootstrap', record.id, 'failed')
        throw error
      }
    }

    // 8. Ready + startup terminal lease (the #400 harness gate reads leases).
    const finalRecord: WorktreeRecord = {
      ...record,
      lifecycle: 'ready',
      ...(bootstrapOutcomes
        ? {
            bootstrap: {
              ...record.bootstrap,
              state: 'completed' as const,
              outcomes: bootstrapOutcomes,
            },
          }
        : {}),
      headSha: await gitRevParse(created.path, 'HEAD'),
      version: record.version + 1,
      updatedAt: nowIso(clock),
    }
    putWorktree(finalRecord)
    leases.acquire({
      scope: input.scope,
      worktreeId: finalRecord.id,
      worktreeGeneration: finalRecord.generation,
      ownerKind: 'terminal',
      ownerId: 'terminal:startup',
      // Until its first terminal or agent has started; what runs then is asked for by itself.
      ttlSeconds: 60,
    })
    log('worktree.created', finalRecord.id, 'granted', {
      kind: 'managed',
      prepared: claimed ? 'claimed' : 'missed',
    })
    settleIndex(created.path)
    // Refill for the next New session, at the base this one used.
    if (input.prepareNext !== false)
      preparedPool?.schedule({ repo: poolRepo(repo), baseDir, baseSha })
    return {
      worktree: finalRecord,
      name,
      ...(includeCopy ? { includeCopy } : {}),
      ...(bootstrapOutcomes ? { bootstrapOutcomes } : {}),
      ...(baseFetchFailed ? { baseNotUpdated: { remote: baseFetchFailed } } : {}),
    }
  }

  /**
   * Files written in the same second as the index look possibly changed, and Adea's own reads take
   * no lock to record that they are not: every status would read all of them again, for good. One
   * status that may write the index settles it. It gives way when something else holds the index.
   */
  function settleIndex(cwd: string): void {
    if (!options.settleIndexMs) return
    setTimeout(() => {
      if (!existsSync(cwd)) return
      void runGit(['-c', 'core.fsmonitor=false', 'status', '--porcelain', '--untracked-files=no'], {
        cwd,
        env: { GIT_OPTIONAL_LOCKS: '1' },
      }).catch(() => undefined)
    }, options.settleIndexMs).unref?.()
  }

  /**
   * Clears what a failed `git worktree add -b` left: git removes the folder but keeps the branch,
   * so the same name was refused on the next try. Only the branch this create made, and only while
   * it still points at the base. Nothing is touched while the git child may still be writing.
   */
  async function discardFailedAdd(
    repo: RepoRecord,
    made: { worktreePath: string; branchRef: string; baseSha: string },
    error: unknown
  ): Promise<void> {
    if (error instanceof GitChildKilledError && !error.exited) return
    const cwd = repo.canonicalRoot
    for (const args of [
      ['worktree', 'remove', '--force', '--force', made.worktreePath],
      ['update-ref', '-d', made.branchRef, made.baseSha],
    ])
      await runGit(args, { cwd }).catch(() => undefined)
  }

  /** Adopt an external worktree after canonical path/gitdir validation. */
  async function adoptWorktree(input: {
    scope: DevScope
    repoId: string
    projectId: string
    worktreePath: string
  }): Promise<WorktreeRecord> {
    const repo = findRepo(input.scope, input.repoId)
    await proveRepoLayout(repo)
    const proof = await proveExternalWorktree({
      worktreePath: input.worktreePath,
      repoRoot: repo.canonicalRoot,
      repoCommonDir: repoCommonDirFor(repo),
    })
    // Each checkout is represented exactly once: a path that already has a
    // live record (managed, external, or the primary) is not re-adopted.
    const refuseRecorded = () => {
      const recorded = loadWorktrees().find(
        (entry) =>
          sameScope(entry.scope, input.scope) &&
          entry.canonicalRoot === proof.canonicalRoot &&
          entry.lifecycle !== 'cleaned' &&
          entry.lifecycle !== 'quarantined'
      )
      if (recorded)
        throw new WorktreeError('invalid_state', 'this checkout already has a worktree record')
    }
    refuseRecorded()
    const branchRef = await currentBranchRef(proof.canonicalRoot)
    const headSha = await gitRevParse(proof.canonicalRoot, 'HEAD').catch(() => undefined)
    // Asked twice at once, only the first makes the record.
    refuseRecorded()
    const record: WorktreeRecord = {
      id: newRecordId(),
      scope: { ...input.scope },
      kind: 'external',
      projectId: input.projectId,
      repoId: repo.id,
      name: proof.canonicalRoot.split(sep).pop() ?? proof.canonicalRoot,
      ...(branchRef ? { branchRef } : {}),
      canonicalRoot: proof.canonicalRoot,
      rootIdentity: proof.identity,
      provenance: 'external',
      ...(headSha ? { headSha } : {}),
      lifecycle: 'ready',
      bootstrap: { state: 'not_started' },
      archived: false,
      generation: 1,
      version: 1,
      createdAt: nowIso(clock),
      updatedAt: nowIso(clock),
    }
    putWorktree(record)
    log('worktree.adopted', record.id, 'granted', { kind: 'external' })
    return record
  }

  /** Archive only: navigation metadata, nothing else. Lossless. */
  function archiveWorktree(input: {
    scope: DevScope
    worktreeId: string
    expectedGeneration: number
  }): WorktreeRecord {
    const record = findWorktree(input.scope, input.worktreeId)
    refusePrimary(record, 'archived')
    if (record.generation !== input.expectedGeneration) {
      throw new WorktreeError('stale_generation', 'worktree generation moved')
    }
    if (record.lifecycle === 'quarantined' || record.lifecycle === 'cleaned') {
      throw new WorktreeError('invalid_state', 'a removed worktree cannot be archived')
    }
    const next: WorktreeRecord = {
      ...record,
      archived: true,
      lifecycle: 'archived',
      generation: record.generation + 1,
      version: record.version + 1,
      updatedAt: nowIso(clock),
    }
    putWorktree(next)
    return next
  }

  function unarchiveWorktree(input: {
    scope: DevScope
    worktreeId: string
    expectedGeneration: number
  }): WorktreeRecord {
    const record = findWorktree(input.scope, input.worktreeId)
    if (record.generation !== input.expectedGeneration) {
      throw new WorktreeError('stale_generation', 'worktree generation moved')
    }
    if (!record.archived) return record
    // A worktree retired with its removed project's repository stays archived: there is no
    // repository record left to act in it through.
    findRepo(input.scope, record.repoId)
    const next: WorktreeRecord = {
      ...record,
      archived: false,
      lifecycle: 'ready',
      generation: record.generation + 1,
      version: record.version + 1,
      updatedAt: nowIso(clock),
    }
    putWorktree(next)
    return next
  }

  /**
   * Remove project (`dev.project.unbind`): retire the records the removed project leaves behind so
   * nothing still resolves through them, while every file on disk stays where it is. A repository
   * record no remaining project uses is dropped from the registry (its root bookmark was just
   * revoked, and a later re-add proves the folder again under its new bookmark); its primary
   * checkout record goes with it, and its other worktrees are archived. A repository a remaining
   * project still uses keeps its record and primary checkout (moved to a remaining project when the
   * removed one held it); only the removed project's own worktrees are archived. Managed bare
   * clones are left to the managed unbind path. Returns what it retired.
   */
  function releaseProject(input: {
    scope: DevScope
    removed: Readonly<{ projectId: string; repoIds: readonly string[] }>
    remaining: ReadonlyArray<Readonly<{ projectId: string; repoIds: readonly string[] }>>
    /** Only these repositories leave the project (a folder removed from it); the rest stay. */
    only?: boolean
  }): { retiredRepoIds: string[]; retiredWorktreeIds: string[] } {
    const projectId = input.removed.projectId
    const removedRepoIds = new Set(input.removed.repoIds)
    const only = input.only === true
    const remainingIds = new Set(input.remaining.map((project) => project.projectId))
    const retiredRepoIds = new Set<string>()
    /** repoId -> the remaining project that now holds its primary checkout. */
    const primaryOwner = new Map<string, string>()
    let reposChanged = false
    const nextRepos: RepoRegistryRecord[] = []
    for (const repo of repoRegistry.load()) {
      const affected =
        sameScope(repo.scope, input.scope) &&
        repo.layout !== 'bare_managed' &&
        (removedRepoIds.has(repo.id) || (!only && repo.projectIds.includes(projectId)))
      if (!affected) {
        nextRepos.push(repo)
        continue
      }
      const users = [
        ...new Set([
          ...repo.projectIds.filter((id) => id !== projectId && remainingIds.has(id)),
          ...input.remaining
            .filter((project) => project.repoIds.includes(repo.id))
            .map((project) => project.projectId),
        ]),
      ]
      const owner = users[0]
      if (owner === undefined) {
        retiredRepoIds.add(repo.id)
        reposChanged = true
        log('repo.retired', repo.id, 'revoked')
        continue
      }
      primaryOwner.set(repo.id, owner)
      const projectIds = repo.projectIds.filter((id) => id !== projectId)
      if (projectIds.length === repo.projectIds.length) {
        nextRepos.push(repo)
        continue
      }
      reposChanged = true
      nextRepos.push({
        ...repo,
        projectIds: projectIds.length > 0 ? projectIds : users,
        version: repo.version + 1,
        updatedAt: nowIso(clock),
      })
    }
    const retiredWorktreeIds: string[] = []
    let worktreesChanged = false
    const nextWorktrees: WorktreeRecord[] = []
    for (const record of loadWorktrees()) {
      const live =
        sameScope(record.scope, input.scope) &&
        record.lifecycle !== 'cleaned' &&
        record.lifecycle !== 'quarantined'
      const repoRetired = retiredRepoIds.has(record.repoId)
      if (
        !live ||
        (only && !removedRepoIds.has(record.repoId)) ||
        (!repoRetired && record.projectId !== projectId)
      ) {
        nextWorktrees.push(record)
        continue
      }
      if (record.kind === 'primary') {
        const owner = repoRetired ? undefined : primaryOwner.get(record.repoId)
        worktreesChanged = true
        if (owner === undefined) {
          // The repository's own checkout is not Adea's: only the record goes.
          retiredWorktreeIds.push(record.id)
          log('worktree.retired', record.id, 'revoked', { kind: 'primary' })
          continue
        }
        nextWorktrees.push({
          ...record,
          projectId: owner,
          version: record.version + 1,
          updatedAt: nowIso(clock),
        })
        continue
      }
      if (record.archived && record.lifecycle === 'archived') {
        nextWorktrees.push(record)
        continue
      }
      worktreesChanged = true
      retiredWorktreeIds.push(record.id)
      log('worktree.retired', record.id, 'revoked', { kind: record.kind })
      nextWorktrees.push({
        ...record,
        archived: true,
        lifecycle: 'archived',
        generation: record.generation + 1,
        version: record.version + 1,
        updatedAt: nowIso(clock),
      })
    }
    // Worktrees first: a failure there leaves the repository records, and so the next attempt,
    // exactly as they were.
    if (worktreesChanged) saveWorktrees(nextWorktrees)
    if (reposChanged) repoRegistry.save(nextRepos)
    return { retiredRepoIds: [...retiredRepoIds], retiredWorktreeIds }
  }

  /** The repository's own setup, when the person approved it and it is on. An unreadable manifest
   *  or approval store runs nothing; the worktree is still made. */
  function approvedSetup(
    repo: RepoRecord,
    record: Pick<WorktreeRecord, 'scope' | 'projectId' | 'canonicalRoot'>
  ) {
    try {
      return options.resolveBootstrap?.({
        scope: record.scope,
        projectId: record.projectId,
        repo: { id: repo.id, canonicalRoot: repo.canonicalRoot, rootIdentity: repo.rootIdentity },
        worktreeRoot: record.canonicalRoot,
      })
    } catch {
      return undefined
    }
  }

  /** Retry a failed bootstrap from the durable workflow binding. */
  async function retryBootstrap(input: {
    scope: DevScope
    worktreeId: string
    signal?: AbortSignal
  }): Promise<WorktreeRecord> {
    const record = findWorktree(input.scope, input.worktreeId)
    if (!record.bootstrap.workflowId || !record.bootstrap.workflowDigest) {
      throw new WorktreeError('invalid_state', 'no bootstrap workflow is bound to this worktree')
    }
    // Both are only in memory: after a restart they are the repository's own setup again, as it is
    // approved now. Without an approval nothing runs.
    let workflow = pendingWorkflows.get(record.id)
    let approval = pendingApprovals.get(record.id)
    if (!workflow || !approval) {
      const approved = approvedSetup(findRepo(input.scope, record.repoId), record)
      workflow = approved?.workflow
      approval = approved?.approval
    }
    if (!workflow || !approval) {
      throw new WorktreeError(
        'bootstrap_denied',
        'bootstrap retry requires the stored workflow and approval'
      )
    }
    const fresh = directoryIdentity(record.canonicalRoot)
    const outcomes = await bootstrapRunner.run({
      worktreeRoot: record.canonicalRoot,
      worktreeIdentity: fresh.identity,
      workflow,
      approval,
      scope: input.scope,
      canonicalRepoRoot: findRepo(input.scope, record.repoId).canonicalRoot,
      signal: input.signal,
    })
    const next: WorktreeRecord = {
      ...record,
      lifecycle: 'ready',
      bootstrap: {
        ...record.bootstrap,
        workflowId: workflow.id,
        workflowDigest: workflowDigest(workflow),
        state: 'completed',
        outcomes,
        failedStepId: undefined,
      },
      failure: undefined,
      generation: record.generation + 1,
      version: record.version + 1,
      updatedAt: nowIso(clock),
    }
    putWorktree(next)
    return next
  }

  /** The primary checkout is the repository itself: it is never archived,
   *  merged back, cleaned up, renamed, or deleted. Typed refusal. */
  function refusePrimary(record: WorktreeRecord, action: string): void {
    if (record.kind === 'primary') {
      throw new WorktreeError('invalid_state', `the primary checkout cannot be ${action}`)
    }
  }

  /** Set (or clear, with a blank title) the local display title of a managed
   *  or external worktree. Metadata only: the version moves, the generation
   *  (the lease/plan fence) does not, and nothing on disk changes. */
  function renameWorktree(input: {
    scope: DevScope
    worktreeId: string
    expectedVersion: number
    title: string
  }): WorktreeRecord {
    const record = findWorktree(input.scope, input.worktreeId)
    refusePrimary(record, 'renamed')
    if (record.version !== input.expectedVersion) {
      throw new WorktreeError('stale_version', 'worktree version moved')
    }
    if (record.lifecycle === 'quarantined' || record.lifecycle === 'cleaned') {
      throw new WorktreeError('invalid_state', 'a removed worktree cannot be renamed')
    }
    const title = input.title.trim()
    if (title.length > WORKTREE_TITLE_MAX_LENGTH) {
      throw new WorktreeError('limit_exceeded', 'worktree title is too long')
    }
    // oxlint-disable-next-line no-control-regex -- titles reject control characters by design
    if (/[\u0000-\u001f\u007f]/.test(title)) {
      throw new WorktreeError('invalid_state', 'worktree title contains control characters')
    }
    if ((record.title ?? '') === title) return record
    const next: WorktreeRecord = {
      ...record,
      title: title.length > 0 ? title : undefined,
      version: record.version + 1,
      updatedAt: nowIso(clock),
    }
    putWorktree(next)
    log('worktree.renamed', record.id, 'granted')
    return next
  }

  /** Line/file counts of each worktree's tracked changes (working tree and
   *  index) against its recorded base commit, or HEAD when no base is
   *  recorded (the primary checkout, adopted worktrees). Local git only,
   *  bounded per worktree, counts only — no paths or content leave here.
   *  Unknown ids refuse the whole call; a worktree whose checkout cannot be
   *  observed right now is omitted rather than reported as clean. */
  async function diffSummary(input: {
    scope: DevScope
    worktreeIds: ReadonlyArray<string>
  }): Promise<WorktreeDiffSummary[]> {
    if (input.worktreeIds.length > DIFF_SUMMARY_MAX_WORKTREES) {
      throw new WorktreeError('limit_exceeded', 'too many worktrees in one diff summary')
    }
    const ids = [...new Set(input.worktreeIds)]
    const records = ids
      .map((id) => findWorktree(input.scope, id))
      .filter(
        (record) =>
          record.lifecycle !== 'cleaned' &&
          record.lifecycle !== 'quarantined' &&
          existsSync(record.canonicalRoot)
      )
    // Four checkouts at a time; the answers keep the request order.
    const summaries = await mapWithConcurrency(
      records,
      DIFF_SUMMARY_CONCURRENCY,
      async (record): Promise<WorktreeDiffSummary | undefined> => {
        const base = record.baseSha ?? 'HEAD'
        const result = await runGit(
          ['diff', '--numstat', '--no-renames', '--no-ext-diff', '--no-textconv', base, '--', '.'],
          {
            cwd: record.canonicalRoot,
            timeoutMs: DIFF_SUMMARY_TIMEOUT_MS,
            maxOutputBytes: DIFF_SUMMARY_MAX_OUTPUT_BYTES,
          }
        ).catch(() => undefined)
        if (!result || result.exitCode !== 0) return undefined
        let added = 0
        let removed = 0
        let filesChanged = 0
        for (const line of result.stdout.split('\n')) {
          if (line.length === 0) continue
          const [addedText, removedText] = line.split('\t')
          filesChanged += 1
          // Binary files report `-`: counted as a changed file, zero lines.
          if (addedText !== '-') added += Number(addedText) || 0
          if (removedText !== '-') removed += Number(removedText) || 0
        }
        return { worktreeId: record.id, added, removed, filesChanged }
      }
    )
    return summaries.filter((summary): summary is WorktreeDiffSummary => summary !== undefined)
  }

  // --- leases ---------------------------------------------------------------

  const leaseApi = {
    acquire: (input: {
      scope: DevScope
      worktreeId: string
      expectedGeneration: number
      ownerKind: LeaseOwnerKind
      ownerId: string
      ttlSeconds?: number
    }): LeaseRecord => {
      const record = findWorktree(input.scope, input.worktreeId)
      if (record.generation !== input.expectedGeneration) {
        throw new WorktreeError('stale_generation', 'worktree generation moved')
      }
      if (record.archived)
        throw new WorktreeError('invalid_state', 'an archived worktree grants no new leases')
      return leases.acquire({
        scope: input.scope,
        worktreeId: input.worktreeId,
        worktreeGeneration: record.generation,
        ownerKind: input.ownerKind,
        ownerId: input.ownerId,
        ttlSeconds: input.ttlSeconds,
      })
    },
    heartbeat: (input: { scope: DevScope; worktreeId: string; leaseId: string }): LeaseView =>
      leases.heartbeat(input),
    release: (input: { scope: DevScope; worktreeId: string; leaseId: string }): LeaseRecord =>
      leases.release(input),
    reconcile: (input: { scope: DevScope; worktreeId: string; leaseId: string }): LeaseRecord =>
      leases.reconcileExpired(input),
    list: (worktreeId: string): LeaseView[] => leases.list(worktreeId),
  }

  // --- merge ----------------------------------------------------------------

  const mergeApi = {
    plan: async (input: {
      scope: DevScope
      worktreeId: string
      expectedGeneration: number
      targetRef: string
      expectedTargetSha?: string
      commitMessage: string
    }): Promise<MergePlan> => {
      const record = findWorktree(input.scope, input.worktreeId)
      if (record.generation !== input.expectedGeneration) {
        throw new WorktreeError('stale_generation', 'worktree generation moved')
      }
      refusePrimary(record, 'merged back')
      if (record.provenance !== 'adea') {
        throw new WorktreeError('external_ownership', 'external worktrees do not merge back')
      }
      const repo = findRepo(input.scope, record.repoId)
      await proveRepoLayout(repo)
      return mergeService.planMerge({
        worktreeId: record.id,
        worktreeRoot: record.canonicalRoot,
        repoPath: repo.canonicalRoot,
        targetRef: input.targetRef,
        expectedTargetSha: input.expectedTargetSha,
        commitMessage: input.commitMessage,
      })
    },
    commit: async (input: {
      scope: DevScope
      plan: MergePlan
      digest: string
      signal?: AbortSignal
    }): Promise<MergeOutcome> => {
      const outcome = await mergeService.commitMerge({
        plan: input.plan,
        digest: input.digest,
        signal: input.signal,
      })
      if (outcome.state === 'conflicted') {
        const record = findWorktree(input.scope, input.plan.worktreeId)
        putWorktree({
          ...record,
          lifecycle: 'conflicted',
          generation: record.generation + 1,
          version: record.version + 1,
          updatedAt: nowIso(clock),
        })
      }
      return outcome
    },
    resume: (input: { recoveryToken: string; resolved: boolean }) =>
      mergeService.resumeMerge(input),
    abort: (recoveryToken: string) => mergeService.abortMerge(recoveryToken),
    deleteBranchIfUnchanged: (input: {
      repoPath: string
      branchRef: string
      expectedSha: string
    }) => mergeService.deleteBranchIfUnchanged(input),
  }

  // --- cleanup --------------------------------------------------------------

  function observeCleanupFacts(input: { record: WorktreeRecord; repo: RepoRecord }): CleanupFacts {
    const record = input.record
    let identityProven = false
    try {
      const fresh = directoryIdentity(record.canonicalRoot)
      identityProven = sameIdentity(fresh.identity, record.rootIdentity)
    } catch {
      identityProven = false
    }
    return {
      worktreeId: record.id,
      generation: record.generation,
      provenance: record.provenance,
      lifecycle: record.lifecycle,
      canonicalRoot: record.canonicalRoot,
      repoPath: input.repo.canonicalRoot,
      headBranch: record.branchRef?.replace('refs/heads/', ''),
      branchRef: record.branchRef,
      headSha: record.headSha,
      dirty: false,
      untracked: false,
      conflicted: false,
      upstreamKnown: false,
      ahead: null,
      behind: null,
      unpushedCommits: null,
      detachedCommits: null,
      isDefaultBranch: false,
      isProtectedBranch: false,
      hasLiveLeases: leases.hasLiveLeases(record.id),
      attachedOwnedResources: [],
      nestedWorktrees: [],
      identityProven,
      gitdirProven: identityProven,
      dangerous: isDangerousCleanupPath(record.canonicalRoot, input.repo.canonicalRoot),
      trashRootUsable: (() => {
        const root = worktreeTrashRoot(record.canonicalRoot)
        const stat = lstatSync(root, { throwIfNoEntry: false })
        return !(stat && (stat.isSymbolicLink() || !stat.isDirectory()))
      })(),
    }
  }

  /** Build a cleanup plan from fresh observations. */
  async function planCleanup(input: {
    scope: DevScope
    worktreeId: string
    expectedGeneration: number
    selectedSteps: ReadonlyArray<CleanupStepKind>
    selectedResourceIds?: ReadonlyArray<string>
    /**
     * The worktree's uncommitted and untracked files were just saved elsewhere (a deleted Worktree
     * session's handoff, #336 Q32), and the branch keeps its commits: neither blocks a plan that
     * leaves the branch alone. Every other blocker stands.
     */
    workSaved?: boolean
  }): Promise<CleanupPlan> {
    const record = findWorktree(input.scope, input.worktreeId)
    refusePrimary(record, 'cleaned up')
    if (record.generation !== input.expectedGeneration) {
      throw new WorktreeError('stale_generation', 'worktree generation moved')
    }
    const repo = findRepo(input.scope, record.repoId)
    await proveRepoLayout(repo)
    const base = observeCleanupFacts({ record, repo })
    const observed = await observeGitFacts({
      record,
      repo,
      protectedBranches: options.protectedBranches?.(repo),
    })
    const facts: CleanupFacts = { ...base, ...observed }
    // A worktree that never had a workflow has nothing to tear down, so its plan does not name the
    // step. One that had a workflow keeps it: without the approval the commit refuses.
    const withoutTeardown =
      !pendingWorkflows.has(record.id) && record.bootstrap.state === 'not_started'
    const plan = buildCleanupPlan({
      planId: newRecordId(),
      facts,
      selectedSteps: withoutTeardown
        ? input.selectedSteps.filter((step) => step !== 'run_teardown')
        : input.selectedSteps,
      selectedResourceIds: input.selectedResourceIds,
      ...(input.workSaved ? { workSaved: true } : {}),
      clock,
    })
    const jobs = [...cleanupJobStore.load().records]
    jobs.push({
      jobId: plan.planId,
      worktreeId: record.id,
      state: plan.blockers.length > 0 ? 'blocked' : 'preflighted',
      createdAt: plan.createdAt,
      observedAt: nowIso(clock),
      generation: record.generation,
      version: 1,
      selectedSteps: [...plan.selectedSteps],
    })
    cleanupJobStore.save(jobs)
    return plan
  }

  function journalFor(jobId: string): CleanupJournal {
    return createCleanupJournal({ file: join(storesDir, 'journal', `${jobId}.jsonl`) })
  }

  /** Execute an approved plan. Facts are re-observed under the repo lock and
   *  any drift refuses the commit; every step journals before its side effect;
   *  a failed step leaves quarantined/recoverable state, never a silent
   *  partial delete. */
  async function commitCleanup(input: {
    scope: DevScope
    plan: CleanupPlan
    digest: string
  }): Promise<CleanupResult> {
    const fields = {
      planId: input.plan.planId,
      worktreeId: input.plan.worktreeId,
      generation: input.plan.generation,
      facts: input.plan.facts,
      blockers: input.plan.blockers,
      selectedSteps: input.plan.selectedSteps,
      selectedResourceIds: input.plan.selectedResourceIds,
    }
    if (createHash('sha256').update(canonicalPlanJson(fields)).digest('hex') !== input.digest) {
      throw new WorktreeError('plan_stale', 'cleanup plan digest does not match the plan')
    }
    const recordAtPlan = findWorktree(input.scope, input.plan.worktreeId)
    refusePrimary(recordAtPlan, 'cleaned up')
    const repo = findRepo(input.scope, recordAtPlan.repoId)
    await proveRepoLayout(repo)
    // A destructive step may only run from a blocker-free plan; the one
    // canonical selection gate is shared with the preview.
    if (cleanupSelectionBlocked(input.plan.blockers, input.plan.selectedSteps)) {
      throw new WorktreeError(
        'cleanup_blocked',
        `cleanup is blocked by ${input.plan.blockers.length} preflight condition(s): ` +
          input.plan.blockers.map((blocker) => blocker.code).join(', ')
      )
    }
    const stepResults: Array<{
      step: CleanupStepKind
      state: 'completed' | 'skipped' | 'failed'
      detail?: string
    }> = []
    const journal = journalFor(input.plan.planId)
    const jobId = input.plan.planId

    return mutationOwner.withMutation(
      {
        repoCommonDir: repo.canonicalRoot,
        operation: 'worktree-cleanup',
        idempotencyKey: jobId,
        timeoutMs: MUTATION_TURN_MS,
      },
      async () => {
        const baseAtCommit = observeCleanupFacts({ record: recordAtPlan, repo })
        const observedAtCommit = await observeGitFacts({
          record: recordAtPlan,
          repo,
          protectedBranches: options.protectedBranches?.(repo),
        })
        const atCommit: CleanupFacts = { ...baseAtCommit, ...observedAtCommit }
        const changedField = factsChanged(input.plan.facts, atCommit)
        if (changedField) {
          throw new WorktreeError(
            'plan_stale',
            `observed fact changed after the plan: ${changedField}`,
            {
              action: 'replan_cleanup',
            }
          )
        }

        const markJob = (state: string) => {
          const all = [...cleanupJobStore.load().records]
          const job = all.find((entry) => entry.jobId === jobId)
          if (job) {
            const index = all.indexOf(job)
            all[index] = { ...job, state, observedAt: nowIso(clock) }
            cleanupJobStore.save(all)
          }
        }
        const selected = new Set(input.plan.selectedSteps)

        // 1. stop_owned_resource (each selected resource, proof-bound)
        if (selected.has('stop_owned_resource')) {
          for (const resourceId of input.plan.selectedResourceIds) {
            const known = input.plan.facts.attachedOwnedResources.find(
              (entry) => entry.id === resourceId
            )
            if (!known) {
              stepResults.push({
                step: 'stop_owned_resource',
                state: 'failed',
                detail: `unknown resource ${resourceId}`,
              })
              markJob('partial')
              throw new WorktreeError(
                'ownership_unproven',
                `cleanup resource ${resourceId} is unknown`
              )
            }
            if (!options.stopResource) {
              stepResults.push({
                step: 'stop_owned_resource',
                state: 'failed',
                detail: 'no stop authority is configured',
              })
              markJob('partial')
              throw new WorktreeError('cleanup_blocked', 'no resource stop authority is configured')
            }
            await runJournaledStep(
              journal,
              {
                jobId,
                worktreeId: recordAtPlan.id,
                step: `stop:${resourceId}`,
                stepInputs: { resourceId, generation: input.plan.facts.generation },
              },
              async () => {
                await options.stopResource!({ id: known.id, kind: known.kind })
                return { stopped: resourceId }
              }
            )
            stepResults.push({
              step: 'stop_owned_resource',
              state: 'completed',
              detail: resourceId,
            })
          }
          markJob('quiescing')
        }

        // 2. run_teardown (approved, argv-only, identity-proven per step)
        if (selected.has('run_teardown')) {
          const workflow = pendingWorkflows.get(recordAtPlan.id)
          const approval = pendingApprovals.get(recordAtPlan.id)
          if (!workflow || !approval) {
            markJob('teardown')
            stepResults.push({
              step: 'run_teardown',
              state: 'failed',
              detail: 'no approved teardown workflow is bound',
            })
            throw new WorktreeError('bootstrap_denied', 'teardown requires an approved workflow')
          }
          await runJournaledStep(
            journal,
            {
              jobId,
              worktreeId: recordAtPlan.id,
              step: 'teardown',
              stepInputs: { digest: workflowDigest(workflow) },
            },
            async () => {
              const preTeardownIdentity = directoryIdentity(recordAtPlan.canonicalRoot)
              await bootstrapRunner.run({
                worktreeRoot: recordAtPlan.canonicalRoot,
                worktreeIdentity: preTeardownIdentity.identity,
                workflow,
                approval,
                scope: input.scope,
                canonicalRepoRoot: repo.canonicalRoot,
              })
              return { tornDown: true }
            }
          )
          stepResults.push({ step: 'run_teardown', state: 'completed' })
        }

        // Undo a completed quarantine after a later step refused. The restored
        // checkout is exactly what the plan observed, so the rollback is
        // journaled (a retry must rerun the quarantine, not replay it) and the
        // record returns to its planned lifecycle. When the folder cannot be
        // restored nothing is claimed: the record says so for an operator.
        const undoQuarantine = (refusedStep?: string) => {
          if (!trash) return
          const restored = restoreWorktreeFromTrash(
            join(trash.trashRoot, trash.entryName),
            recordAtPlan.canonicalRoot
          )
          const current = findWorktree(input.scope, recordAtPlan.id)
          if (!restored) {
            putWorktree({ ...current, lifecycle: 'recovery_required', updatedAt: nowIso(clock) })
            markJob('recovery_required')
            return
          }
          journal.append({
            jobId,
            worktreeId: recordAtPlan.id,
            seq: journal.lastSeq(jobId) + 1,
            step: 'quarantine',
            state: 'rolled_back',
            result: { restored: true },
          })
          if (refusedStep) {
            // The refusing step changed nothing; close its `started` entry so a
            // later resume sees a fully rolled-back job, not an interrupted one.
            journal.append({
              jobId,
              worktreeId: recordAtPlan.id,
              seq: journal.lastSeq(jobId) + 1,
              step: refusedStep,
              state: 'rolled_back',
              result: { refused: true },
            })
          }
          const { quarantine: _quarantine, ...withoutQuarantine } = current
          putWorktree({
            ...withoutQuarantine,
            lifecycle: recordAtPlan.lifecycle,
            generation: current.generation + 1,
            version: current.version + 1,
            updatedAt: nowIso(clock),
          })
          markJob('partial')
        }

        // 3. quarantine_worktree (rename into trash, double identity proof)
        let trash:
          | { trashRoot: string; entryName: string; identity: { device: string; inode: string } }
          | undefined
        // Read while the folder still names it: the registration must be gone at the end.
        const adminEntry = await worktreeAdminEntryName(recordAtPlan.canonicalRoot).catch(
          () => null
        )
        const folderMissing = input.plan.facts.folderMissing === true
        if (selected.has('quarantine_worktree') && folderMissing) {
          stepResults.push({
            step: 'quarantine_worktree',
            state: 'skipped',
            detail: 'the folder was already deleted',
          })
        } else if (selected.has('quarantine_worktree')) {
          trash = await runJournaledStep(
            journal,
            { jobId, worktreeId: recordAtPlan.id, step: 'quarantine' },
            async () => {
              const fresh = directoryIdentity(recordAtPlan.canonicalRoot)
              const moved = quarantineWorktree({
                worktreeId: recordAtPlan.id,
                worktreePath: fresh.path,
                repoPath: repo.canonicalRoot,
                expectedIdentity: {
                  device: fresh.identity.device ?? '',
                  inode: fresh.identity.inode ?? '',
                },
                clock,
              })
              return {
                trashRoot: moved.trashRoot,
                entryName: moved.entryName,
                identity: {
                  device: fresh.identity.device ?? '',
                  inode: fresh.identity.inode ?? '',
                },
              }
            }
          )
          putWorktree({
            ...recordAtPlan,
            lifecycle: 'quarantined',
            quarantine: trash,
            generation: recordAtPlan.generation + 1,
            version: recordAtPlan.version + 1,
            updatedAt: nowIso(clock),
          })
          stepResults.push({ step: 'quarantine_worktree', state: 'completed' })
        }

        const stillRegistered = async () =>
          (await discoverWorktrees(repo.canonicalRoot)).some((entry) =>
            samePath(entry.path, recordAtPlan.canonicalRoot)
          )

        // 4. unregister_worktree (git registration cleanup; restore on failure)
        if (selected.has('unregister_worktree')) {
          await runJournaledStep(
            journal,
            { jobId, worktreeId: recordAtPlan.id, step: 'unregister' },
            async () => {
              const removed = options.pruneRegistrations
                ? await options.pruneRegistrations(repo.canonicalRoot)
                : trash || (folderMissing && (await stillRegistered()))
                  ? // Only this worktree's registration: a prune also forgets every other worktree
                    // whose folder is away for now (moved by hand, on a drive not mounted).
                    await runGit(['worktree', 'remove', '--force', recordAtPlan.canonicalRoot], {
                      cwd: repo.canonicalRoot,
                    })
                  : { exitCode: 0, stderr: '' }
              if (removed.exitCode !== 0) {
                undoQuarantine('unregister')
                throw new WorktreeError(
                  'rollback_failed',
                  `git could not unregister the worktree: ${removed.stderr.trim().slice(0, 256)}`
                )
              }
              if (adminEntry && adminEntryExists(repoCommonDirFor(repo), adminEntry)) {
                undoQuarantine('unregister')
                throw new WorktreeError('rollback_failed', 'the git registration entry survived')
              }
              return { unregistered: true }
            }
          )
          stepResults.push({ step: 'unregister_worktree', state: 'completed' })
        }

        // 5. delete_branch (expected-SHA CAS; only after proven integration)
        if (selected.has('delete_branch')) {
          if (!input.plan.facts.branchRef || !input.plan.facts.headSha) {
            throw new WorktreeError(
              'invalid_state',
              'branch deletion requires recorded branch facts'
            )
          }
          const facts = input.plan.facts
          if ((facts.ahead ?? 0) > 0 || facts.unpushedCommits !== 0) {
            throw new WorktreeError(
              'unpushed',
              'branch deletion requires proven integration (pushed/merged)'
            )
          }
          // Git deletes a branch under the checkout that is on it, and leaves it with no commit.
          const inUse = (await discoverWorktrees(repo.canonicalRoot)).some(
            (entry) =>
              entry.branchRef === facts.branchRef &&
              !samePath(entry.path, recordAtPlan.canonicalRoot)
          )
          if (inUse) {
            stepResults.push({
              step: 'delete_branch',
              state: 'skipped',
              detail: 'the branch is checked out in another worktree, so it is kept',
            })
          } else {
            await runJournaledStep(
              journal,
              { jobId, worktreeId: recordAtPlan.id, step: 'delete_branch' },
              async () => {
                await mergeService.deleteBranchIfUnchanged({
                  repoPath: repo.canonicalRoot,
                  branchRef: facts.branchRef!,
                  expectedSha: facts.headSha!,
                })
                return { deleted: facts.branchRef }
              }
            )
            stepResults.push({ step: 'delete_branch', state: 'completed' })
          }
        }

        // 6. delete_quarantine (immediate, identity-proven) or leave for sweep
        if (selected.has('delete_quarantine') && trash) {
          await runJournaledStep(
            journal,
            { jobId, worktreeId: recordAtPlan.id, step: 'delete_quarantine' },
            async () => {
              await removeQuarantinedWorktree({
                trashRoot: trash.trashRoot,
                entryName: trash.entryName,
              })
              return { deleted: trash.entryName }
            }
          )
          stepResults.push({ step: 'delete_quarantine', state: 'completed' })
        } else if (selected.has('delete_quarantine')) {
          stepResults.push({
            step: 'delete_quarantine',
            state: 'skipped',
            detail: 'nothing was quarantined, so there was nothing to delete',
          })
        }
        if (selected.has('prune_retained_data')) {
          stepResults.push({
            step: 'prune_retained_data',
            state: 'completed',
            detail: 'dependency templates are cleared through the template cache',
          })
        }

        // Retire the directory name: harness stores key by cwd; never reuse.
        // Only a plan that actually removed the checkout changes its lifecycle.
        // A narrowed plan (retained data only, a resource stop) leaves the live
        // worktree exactly as it was; it must never be recorded as cleaned.
        if (trash || (folderMissing && selected.has('quarantine_worktree'))) {
          retireNames(repo.canonicalRoot, [recordAtPlan.name])
          const finalLifecycle: WorktreeLifecycle =
            !trash || selected.has('delete_quarantine') ? 'cleaned' : 'quarantined'
          putWorktree({
            ...recordAtPlan,
            lifecycle: finalLifecycle,
            generation: recordAtPlan.generation + 1,
            version: recordAtPlan.version + 1,
            updatedAt: nowIso(clock),
          })
        }
        markJob('completed')
        return { planId: jobId, worktreeId: recordAtPlan.id, state: 'completed', stepResults }
      }
    )
  }

  /** Resume an interrupted cleanup job: completed journal steps are skipped
   *  when the plan is re-approved; a quarantined-but-unfinished record is
   *  surfaced as recovery, never silently finished. */
  async function resumeCleanup(input: {
    scope: DevScope
    worktreeId: string
    jobId: string
  }): Promise<CleanupResult> {
    const journal = journalFor(input.jobId)
    const record = findWorktree(input.scope, input.worktreeId)
    refusePrimary(record, 'cleaned up')
    const jobs = [...cleanupJobStore.load().records]
    const job = jobs.find((entry) => entry.jobId === input.jobId)
    const latest = journal.latestSteps(input.jobId)
    const selectedSteps = job?.selectedSteps ?? []

    const recoveryResults = (): CleanupResult['stepResults'] =>
      selectedSteps.map((step) => {
        const entry =
          step === 'stop_owned_resource'
            ? [...latest.entries()].find(([name]) => name.startsWith('stop:'))?.[1]
            : latest.get(cleanupJournalStepName(step))
        if (!entry) {
          return { step, state: 'skipped', detail: 'step was not reached before interruption' }
        }
        if (entry.state === 'completed') return { step, state: 'completed' }
        if (entry.state === 'rolled_back')
          return { step, state: 'rolled_back', detail: 'rolled back safely' }
        return { step, state: 'failed', detail: 'step was interrupted before durable completion' }
      })

    // The only automatic rollback is the narrow crash window after a proven
    // quarantine rename and before the worktree record update. The journal may
    // not have the move yet; its trash record does. Later steps
    // may have changed Git registration or deleted the trash entry, so those
    // cases remain recovery_required for an explicit operator decision.
    const quarantine = latest.get('quarantine')
    const laterStepExists = [...latest.keys()].some((step) => step !== 'quarantine')
    if (
      (quarantine?.state === 'completed' || quarantine?.state === 'started') &&
      !laterStepExists &&
      record.lifecycle !== 'quarantined' &&
      record.lifecycle !== 'cleaned'
    ) {
      const rootIdentity = {
        device: record.rootIdentity.device ?? '',
        inode: record.rootIdentity.inode ?? '',
      }
      const moved =
        quarantine.state === 'started' && rootIdentity.device && rootIdentity.inode
          ? findQuarantinedEntry({
              worktreeId: record.id,
              worktreePath: record.canonicalRoot,
              identity: rootIdentity,
            })
          : undefined
      const result = moved ? { ...moved, identity: rootIdentity } : quarantine.result
      const trashRoot = typeof result?.trashRoot === 'string' ? result.trashRoot : undefined
      const entryName = typeof result?.entryName === 'string' ? result.entryName : undefined
      const identity = result?.identity
      const identityMatches =
        identity &&
        typeof identity === 'object' &&
        (identity as { device?: unknown }).device === record.rootIdentity.device &&
        (identity as { inode?: unknown }).inode === record.rootIdentity.inode
      const expectedTrashRoot = resolve(worktreeTrashRoot(record.canonicalRoot))
      const trashPath = trashRoot && entryName ? join(resolve(trashRoot), entryName) : undefined
      const provenanceProven =
        trashRoot !== undefined &&
        entryName !== undefined &&
        isTrashEntryName(entryName) &&
        resolve(trashRoot) === expectedTrashRoot &&
        trashPath === resolve(join(trashRoot, entryName)) &&
        identityMatches === true &&
        !existsSync(record.canonicalRoot) &&
        existsSync(trashPath)
      if (provenanceProven && restoreWorktreeFromTrash(trashPath, record.canonicalRoot)) {
        const rolledBack = journal.append({
          jobId: input.jobId,
          worktreeId: record.id,
          seq: journal.lastSeq(input.jobId) + 1,
          step: 'quarantine',
          state: 'rolled_back',
          result: { restored: true },
        })
        latest.set('quarantine', rolledBack)
        const index = job ? jobs.indexOf(job) : -1
        if (index >= 0 && job) {
          jobs[index] = { ...job, state: 'partial', observedAt: nowIso(clock) }
          cleanupJobStore.save(jobs)
        }
        return {
          planId: input.jobId,
          worktreeId: input.worktreeId,
          state: 'partial',
          stepResults: recoveryResults(),
        }
      }
    }

    // Every journaled step was rolled back: the checkout is back where the plan
    // found it, so a repeated resume reports that again and changes nothing.
    // (Marking it recovery_required here would flag a healthy worktree.)
    if (
      latest.size > 0 &&
      [...latest.values()].every((entry) => entry.state === 'rolled_back') &&
      record.lifecycle !== 'quarantined' &&
      record.lifecycle !== 'cleaned' &&
      record.lifecycle !== 'recovery_required'
    ) {
      return {
        planId: input.jobId,
        worktreeId: input.worktreeId,
        state: 'partial',
        stepResults: recoveryResults(),
      }
    }

    // A job that already completed has nothing to recover: report it before any
    // recovery mutation, so a lost response or a restart followed by a resume
    // cannot flag a healthy retained checkout (a narrowed plan leaves it live).
    if (job && job.state === 'completed') {
      return {
        planId: input.jobId,
        worktreeId: input.worktreeId,
        state: 'completed',
        // Report only what the journal proves ran. Retained-data pruning is the
        // one selected step that never journals, so it is the one completed
        // step without an entry. Any other selected step with no entry never ran
        // (for example a deletion with nothing quarantined): it is skipped, never
        // reported as completed.
        stepResults: recoveryResults().map((result) =>
          result.step === 'prune_retained_data'
            ? {
                step: result.step,
                state: 'completed' as const,
                detail: 'dependency templates are cleared through the template cache',
              }
            : result.state === 'skipped'
              ? { ...result, detail: 'step was selected but did not run in this job' }
              : result
        ),
      }
    }
    if (record.lifecycle !== 'quarantined' && record.lifecycle !== 'cleaned') {
      putWorktree({ ...record, lifecycle: 'recovery_required', updatedAt: nowIso(clock) })
    }
    // Recovery state is a result, not an exception: the caller needs the
    // structured state to render re-plan/re-approve remediation.
    return {
      planId: input.jobId,
      worktreeId: input.worktreeId,
      state: 'recovery_required',
      stepResults:
        recoveryResults().length > 0
          ? recoveryResults()
          : [
              {
                step: 'quarantine_worktree',
                state: 'failed',
                detail: 'cleanup job has no durable plan; re-plan and re-approve to continue',
              },
            ],
    }
  }

  // --- trash sweep ------------------------------------------------------------

  const sweepApi = {
    begin: (trashRoots: ReadonlyArray<string>) => trashSweeper.beginSweep(trashRoots),
    page: (maxEntries: number) => trashSweeper.sweepPage(maxEntries),
    pending: () => trashSweeper.pendingCount(),
  }

  // --- templates --------------------------------------------------------------

  const templateApi = {
    status: (scope: DevScope, projectId: string) => templates.status(scope, projectId),
    beginBuild: (input: Parameters<TemplateCache['beginBuild']>[0]) => templates.beginBuild(input),
    materialize: (input: Parameters<TemplateCache['materialize']>[0]) =>
      templates.materialize(input),
    clear: (scope: DevScope, projectId: string) => templates.clear(scope, projectId),
  }

  /**
   * A worktree still in setup when the service starts was left by a process that ended: nothing
   * finishes that setup, and its session would wait for it forever. It fails like any other
   * interrupted setup, with the checkout as it is. One another live process is making is left.
   */
  function failInterruptedSetups(): void {
    const all = loadWorktrees()
    const interrupted = all.filter((record) => {
      if (record.lifecycle !== 'bootstrapping') return false
      const repo = loadRepos().find((entry) => entry.id === record.repoId)
      const owner = repo && mutationOwner.lockOwner(repo.canonicalRoot)
      return !owner || owner.pid === machinePid() || !processAlive(owner.pid)
    })
    if (interrupted.length === 0) return
    saveWorktrees(
      all.map((record) =>
        interrupted.includes(record)
          ? {
              ...record,
              lifecycle: 'failed',
              bootstrap: { ...record.bootstrap, state: 'failed' },
              failure: 'Setup was interrupted when Adea stopped.',
              version: record.version + 1,
              updatedAt: nowIso(clock),
            }
          : record
      )
    )
  }
  try {
    failInterruptedSetups()
  } catch {
    // Records that cannot be read or saved now are reported by the operation that needs them.
  }

  /**
   * Lists every worktree Git was still making when the app ended. Its missing files are written;
   * a file that is there is never replaced or removed, because the person may have used the folder
   * since. What cannot be finished is listed as failed, so it can be seen and removed.
   */
  async function finishInterruptedCreates(): Promise<void> {
    for (const entry of creatingStore.load().records) {
      const repo = loadRepos().find((candidate) => candidate.id === entry.repoId)
      if (!repo) {
        doneCreating(entry.id)
        continue
      }
      await mutationOwner.withMutation(
        { repoCommonDir: repo.canonicalRoot, operation: 'worktree-create' },
        async () => {
          // Another process may have been making it, and be done now.
          if (!creatingStore.load().records.some((candidate) => candidate.id === entry.id)) return
          await finishInterruptedCreate(entry, repo)
          doneCreating(entry.id)
        }
      )
    }
  }

  async function finishInterruptedCreate(entry: CreatingWorktree, repo: RepoRecord) {
    if (!lstatSync(entry.path, { throwIfNoEntry: false })?.isDirectory()) return
    const { path: canonicalRoot, identity: rootIdentity } = directoryIdentity(entry.path)
    if (loadWorktrees().some((record) => record.canonicalRoot === canonicalRoot)) return
    if (!(await proveWorktreeRegistration(canonicalRoot))) return
    if ((await currentBranchRef(canonicalRoot)) !== entry.branchRef) return
    const git = (args: string[]) => runGitChecked(args, { cwd: canonicalRoot })
    let whole = false
    try {
      // Git writes the index last: without one, build it and add only the files that are missing.
      const { stdout: index } = await git([
        'rev-parse',
        '--path-format=absolute',
        '--git-path',
        'index',
      ])
      if (!existsSync(index.trim())) {
        await git(['read-tree', 'HEAD'])
        await runGit(['checkout-index', '--all', '--quiet'], { cwd: canonicalRoot })
      }
      whole = (await git(['status', '--porcelain'])).stdout.trim() === ''
    } catch {
      // Listed as failed below.
    }
    const setup = approvedSetup(repo, { ...entry, canonicalRoot })
    const at = nowIso(clock)
    putWorktree({
      id: entry.id,
      scope: entry.scope,
      kind: 'managed',
      projectId: entry.projectId,
      repoId: entry.repoId,
      name: entry.name,
      branchRef: entry.branchRef,
      canonicalRoot,
      rootIdentity,
      provenance: 'adea',
      baseRef: entry.baseRef,
      baseSha: entry.baseSha,
      headRef: entry.branchRef,
      headSha: await gitRevParse(canonicalRoot, 'HEAD').catch(() => entry.baseSha),
      lifecycle: whole && !setup ? 'ready' : 'failed',
      bootstrap: setup
        ? {
            state: 'failed',
            workflowId: setup.workflow.id,
            workflowDigest: workflowDigest(setup.workflow),
          }
        : { state: 'not_started' },
      ...(whole && !setup ? {} : { failure: 'Setup was interrupted when Adea stopped.' }),
      archived: false,
      generation: 1,
      version: 1,
      createdAt: entry.createdAt,
      updatedAt: at,
    })
    log('worktree.created', entry.id, 'recovered', { kind: 'managed' })
  }
  /** A plain folder added by a version that gave folders no checkout gets its one now. */
  async function listPlainFolders(): Promise<void> {
    for (const repo of loadRepos())
      if (repo.kind === 'folder' && !primaryRecordFor(repo.scope, repo.id))
        await ensurePrimaryWorktree({ scope: repo.scope, repoId: repo.id }).catch(() => undefined)
  }
  void Promise.resolve()
    .then(listPlainFolders)
    .catch(() => undefined)

  const interruptedCreates = Promise.resolve()
    .then(finishInterruptedCreates)
    .catch((error: unknown) => {
      console.error('[dev-runtime] an interrupted worktree could not be finished', error)
    })

  return Object.freeze({
    /** Settles once worktrees the app ended in the middle of making are listed. */
    interruptedCreates,
    registerRepo,
    refreshRepo,
    listRepos: (scope: DevScope) => loadRepos().filter((entry) => sameScope(entry.scope, scope)),
    ensurePrimaryWorktree,
    followCheckouts,
    createWorktree,
    prepareWorktrees,
    discardPreparedWorktrees,
    sweepPreparedWorktrees,
    preparedIdle: () => preparedPool?.idle() ?? Promise.resolve(),
    adoptWorktree,
    listWorktrees,
    registeredRoots,
    renameWorktree,
    diffSummary,
    getWorktree: (scope: DevScope, worktreeId: string) => findWorktree(scope, worktreeId),
    managedSourceAuthorityRoot,
    archiveWorktree,
    unarchiveWorktree,
    releaseProject,
    retryBootstrap,
    bindBootstrap: bindBootstrapApi,
    leases: leaseApi,
    merge: mergeApi,
    planCleanup,
    commitCleanup,
    resumeCleanup,
    sweep: sweepApi,
    templates: templateApi,
    retiredNames: (scope: DevScope, repoId: string) => {
      const repo = findRepo(scope, repoId)
      return retiredRegistryFor(repo.canonicalRoot)
    },
  })

  function bindBootstrapApi(input: {
    worktreeId: string
    workflow: BootstrapWorkflow
    approval: BootstrapApproval
  }): void {
    pendingWorkflows.set(input.worktreeId, input.workflow)
    pendingApprovals.set(input.worktreeId, input.approval)
  }
}

export type WorktreeService = ReturnType<typeof createWorktreeService>
