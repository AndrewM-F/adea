// Cleanup preflight: pure blocker computation over observed facts.
//
// `Complete and clean` refuses destructive steps unless every blocking fact is
// resolved or the user deliberately selects a narrower plan. The plan carries
// immutable observed facts plus a digest; commit refuses if any fact changed
// between plan and commit. Expiry, suspect state, and unknown facts grant no
// authority — they are blockers, exactly like dirty or unpushed state.
import { createHash } from 'node:crypto'

import type { WorktreeErrorCode } from './errors'

export type CleanupFacts = Readonly<{
  worktreeId: string
  generation: number
  provenance: 'adea' | 'external'
  lifecycle: string
  canonicalRoot: string
  repoPath: string
  headBranch?: string
  branchRef?: string
  headSha?: string
  /** Working tree has modified tracked files. */
  dirty: boolean
  /** Working tree has untracked files. */
  untracked: boolean
  conflicted: boolean
  /** Upstream known; when false, ahead/behind are unknown. */
  upstreamKnown: boolean
  ahead: number | null
  behind: number | null
  /** Commits on the branch that no remote ref and no other branch contains; null when it could
   *  not be measured (unknown push state fails closed). */
  unpushedCommits: number | null
  /** Commits only the worktree's detached HEAD holds, so they go with the folder; 0 on a branch,
   *  null when it could not be measured. */
  detachedCommits: number | null
  /** Submodules with changes, stashes or commits no remote has; null when they could not be read.
   *  Their repositories live in the worktree's own git folder and go with it. */
  submoduleWork?: ReadonlyArray<string> | null
  /** Changed files the person told git not to look at (skip-worktree, assume-unchanged): no status
   *  or diff shows them, so nothing saves them; null when they could not be read. */
  hiddenChanges?: ReadonlyArray<string> | null
  /** `git worktree lock` holds it: git keeps the registration and the branch until it is unlocked. */
  locked?: boolean
  isDefaultBranch: boolean
  isProtectedBranch: boolean
  hasLiveLeases: boolean
  /** Adea-owned resources (terminals, harness runs, servers) still attached. */
  attachedOwnedResources: ReadonlyArray<Readonly<{ id: string; kind: string }>>
  /** Registered worktrees whose path is inside this one. */
  nestedWorktrees: ReadonlyArray<string>
  /** The folder was already deleted by hand: only its registration and record are left to clear. */
  folderMissing?: boolean
  /** Canonical path + directory identity + gitdir backlink all proven just now. */
  identityProven: boolean
  gitdirProven: boolean
  dangerous: boolean
  trashRootUsable: boolean
}>

export type CleanupBlocker = Readonly<{
  code: WorktreeErrorCode
  detail: string
  /** True when the user may deliberately narrow the plan instead of resolving
   *  the underlying condition (e.g. archive-without-delete alternatives). */
  narrowable: boolean
  /** True for work that saving the files and keeping the branch does not keep. */
  unsaved?: true
}>

const CLEANUP_STEP_KINDS = [
  'stop_owned_resource',
  'run_teardown',
  'quarantine_worktree',
  'unregister_worktree',
  'delete_quarantine',
  'delete_branch',
  'prune_retained_data',
] as const

export type CleanupStepKind = (typeof CLEANUP_STEP_KINDS)[number]

const HARD_BLOCKERS: ReadonlyArray<CleanupBlocker> = [
  {
    code: 'external_ownership',
    detail: 'external worktrees are never managed-deleted',
    narrowable: false,
  },
]

export function computeCleanupBlockers(facts: CleanupFacts): CleanupBlocker[] {
  const blockers: CleanupBlocker[] = []
  const add = (code: WorktreeErrorCode, detail: string, narrowable = false) =>
    blockers.push({ code, detail, narrowable })

  // A folder that is gone has no identity to prove, and nothing of it is deleted.
  if (!facts.identityProven && !facts.folderMissing)
    add('identity_mismatch', 'worktree path/identity is unproven')
  if (!facts.gitdirProven && !facts.folderMissing)
    add('gitdir_unproven', 'gitdir backlink could not be proven')
  if (facts.provenance === 'external') {
    blockers.push(...HARD_BLOCKERS)
  }
  if (facts.dangerous) add('dangerous_path', 'path is a dangerous deletion target')
  if (!facts.trashRootUsable) add('dangerous_path', 'trash root is a symlink or not a directory')
  if (facts.dirty) add('dirty', 'working tree has uncommitted modifications')
  if (facts.untracked) add('dirty', 'working tree has untracked files')
  if (facts.conflicted) add('conflicted', 'merge conflicts are unresolved')
  if (facts.unpushedCommits === null)
    add('unpushed', 'no upstream is configured; push state is unknown')
  else if ((facts.ahead ?? 0) > 0 || facts.unpushedCommits > 0)
    add('unpushed', 'the branch has unpushed commits')
  if (facts.upstreamKnown && facts.behind === null) add('behind', 'behind state is unknown')
  if (facts.detachedCommits !== 0) {
    blockers.push({
      code: 'unpushed',
      detail:
        facts.detachedCommits === null
          ? 'commits on no branch could not be ruled out'
          : `${facts.detachedCommits} commit(s) are on no branch; make a branch for them first`,
      narrowable: false,
      unsaved: true,
    })
  }
  if (facts.submoduleWork === null)
    add('nested_worktree', 'work in its submodules could not be ruled out')
  else if (facts.submoduleWork?.length)
    add(
      'nested_worktree',
      `submodule work is saved nowhere else, push it first: ${facts.submoduleWork.slice(0, 5).join(', ')}`
    )
  if (facts.hiddenChanges === null)
    add('cleanup_blocked', 'changes hidden from git status could not be ruled out')
  else if (facts.hiddenChanges?.length)
    add(
      'cleanup_blocked',
      `changes hidden from git status would be lost, run \`git update-index --no-skip-worktree --no-assume-unchanged\` on them first: ${facts.hiddenChanges.slice(0, 5).join(', ')}`
    )
  if (facts.locked)
    add('cleanup_blocked', 'the worktree is locked in git; run `git worktree unlock` on it first')
  if (facts.isDefaultBranch) add('protected_branch', 'the checked-out branch is the default branch')
  if (facts.isProtectedBranch) add('protected_branch', 'the checked-out branch is protected')
  if (facts.hasLiveLeases)
    add('leased', 'it was just made or is still in use; try again in a minute')
  if (facts.attachedOwnedResources.length > 0) {
    add('leased', `${facts.attachedOwnedResources.length} owned resource(s) are still attached`)
  }
  if (facts.nestedWorktrees.length > 0) {
    add('nested_worktree', `contains ${facts.nestedWorktrees.length} nested registered worktree(s)`)
  }
  if (facts.lifecycle === 'archived') {
    // Archived is a navigation state only; it neither blocks nor authorizes.
  }
  return blockers
}

export type CleanupPlan = Readonly<{
  planId: string
  worktreeId: string
  generation: number
  facts: CleanupFacts
  blockers: ReadonlyArray<CleanupBlocker>
  /** Steps the user selected. Destructive steps require zero blockers. */
  selectedSteps: ReadonlyArray<CleanupStepKind>
  selectedResourceIds: ReadonlyArray<string>
  digest: string
  createdAt: string
}>

export type CleanupResult = Readonly<{
  planId: string
  worktreeId: string
  state: 'completed' | 'partial' | 'blocked' | 'recovery_required'
  stepResults: ReadonlyArray<
    Readonly<{
      step: CleanupStepKind
      state: 'completed' | 'skipped' | 'failed' | 'rolled_back'
      detail?: string
    }>
  >
}>

function planDigestOf(plan: Omit<CleanupPlan, 'digest' | 'createdAt'>): string {
  return createHash('sha256').update(canonicalPlanJson(plan)).digest('hex')
}

export function canonicalPlanJson(plan: Omit<CleanupPlan, 'digest' | 'createdAt'>): string {
  return JSON.stringify({
    planId: plan.planId,
    worktreeId: plan.worktreeId,
    generation: plan.generation,
    facts: plan.facts,
    blockers: plan.blockers,
    selectedSteps: plan.selectedSteps.toSorted(),
    selectedResourceIds: plan.selectedResourceIds.toSorted(),
  })
}

/** Build a plan from facts. The plan carries its blockers so the caller can
 *  display exactly what blocks destructive steps; committing a plan whose
 *  destructive steps meet blockers is refused by the executor. */
const DESTRUCTIVE_CLEANUP_STEPS: ReadonlyArray<CleanupStepKind> = [
  'stop_owned_resource',
  'run_teardown',
  'quarantine_worktree',
  'unregister_worktree',
  'delete_quarantine',
  'delete_branch',
]

/**
 * The one destructive-selection gate: a plan whose destructive steps meet a
 * blocker may not run, while a narrower plan (non-destructive steps only)
 * stays allowed. The executor and the preview both call this, so the
 * confirmation surface and the write path can never disagree about whether a
 * narrowed plan is permitted.
 */
export function cleanupHasDestructiveStep(selectedSteps: readonly CleanupStepKind[]): boolean {
  return selectedSteps.some((step) => DESTRUCTIVE_CLEANUP_STEPS.includes(step))
}

/**
 * A blocker a plan may drop once the worktree's uncommitted and untracked files were saved and the
 * branch, with every commit on it, stays: dirty and untracked files (saved), and unpushed or unknown
 * push state (the branch is kept). Never while the plan deletes the branch, and never work neither
 * of the two keeps (`unsaved`).
 */
function waivedForSavedWork(
  blocker: Readonly<{ code: string; unsaved?: true }>,
  selectedSteps: readonly CleanupStepKind[]
): boolean {
  if (blocker.unsaved || selectedSteps.includes('delete_branch')) return false
  return blocker.code === 'dirty' || blocker.code === 'unpushed' || blocker.code === 'behind'
}

/**
 * The one destructive-selection gate: a plan whose destructive steps meet a
 * blocker may not run, while a narrower plan (non-destructive steps only)
 * stays allowed. The executor and the preview both call this, so the
 * confirmation surface and the write path can never disagree about whether a
 * narrowed plan is permitted.
 */
export function cleanupSelectionBlocked(
  blockers: readonly Readonly<{ code: string }>[],
  selectedSteps: readonly CleanupStepKind[]
): boolean {
  return blockers.length > 0 && cleanupHasDestructiveStep(selectedSteps)
}

export function buildCleanupPlan(input: {
  planId: string
  facts: CleanupFacts
  selectedSteps: ReadonlyArray<CleanupStepKind>
  selectedResourceIds?: ReadonlyArray<string>
  /** Uncommitted and untracked work was saved elsewhere first (see `waivedForSavedWork`). */
  workSaved?: boolean
  clock?: () => Date
}): CleanupPlan {
  const selected = [...new Set(input.selectedSteps)]
  const blockers = computeCleanupBlockers(input.facts).filter(
    (blocker) => !(input.workSaved && waivedForSavedWork(blocker, selected))
  )
  const fields = {
    planId: input.planId,
    worktreeId: input.facts.worktreeId,
    generation: input.facts.generation,
    facts: input.facts,
    blockers,
    selectedSteps: selected,
    selectedResourceIds: input.selectedResourceIds ?? [],
  }
  return {
    ...fields,
    digest: planDigestOf(fields),
    createdAt: (input.clock ?? (() => new Date()))().toISOString(),
  }
}

/** Commit-time fact revalidation: any drift between the planned facts and the
 *  facts observed at commit is a refusal. */
export function factsChanged(planned: CleanupFacts, observed: CleanupFacts): string | null {
  const fields: ReadonlyArray<keyof CleanupFacts> = [
    'worktreeId',
    'generation',
    'provenance',
    'headSha',
    'dirty',
    'untracked',
    'conflicted',
    'upstreamKnown',
    'ahead',
    'behind',
    'unpushedCommits',
    'detachedCommits',
    'submoduleWork',
    'hiddenChanges',
    'locked',
    'folderMissing',
    'isDefaultBranch',
    'isProtectedBranch',
    'hasLiveLeases',
    'identityProven',
    'gitdirProven',
    'dangerous',
    'trashRootUsable',
  ]
  for (const field of fields) {
    if (JSON.stringify(planned[field]) !== JSON.stringify(observed[field])) {
      return field
    }
  }
  const plannedAttached = planned.attachedOwnedResources
    .map((entry) => entry.id)
    .toSorted()
    .join(',')
  const observedAttached = observed.attachedOwnedResources
    .map((entry) => entry.id)
    .toSorted()
    .join(',')
  if (plannedAttached !== observedAttached) return 'attachedOwnedResources'
  const plannedNested = planned.nestedWorktrees.toSorted().join(',')
  const observedNested = observed.nestedWorktrees.toSorted().join(',')
  if (plannedNested !== observedNested) return 'nestedWorktrees'
  return null
}

/** What still runs in a worktree: its terminals (shells and agents), Chat agents and project actions. */
export type WorktreeRunning = Readonly<{ terminals: number; agents: number; actions: number }>

/** Why a worktree cannot be deleted now although its files and commits are safe. */
export function runningBlocker(running: WorktreeRunning | undefined): string | undefined {
  if (running?.terminals)
    return `${running.terminals} ${running.terminals === 1 ? 'terminal is' : 'terminals are'} still running in it; close the session first`
  if (running?.agents)
    return `${running.agents} ${running.agents === 1 ? 'agent is' : 'agents are'} still running in it; close the session first`
  if (running?.actions)
    return `${running.actions} project ${running.actions === 1 ? 'action is' : 'actions are'} still running in it; stop ${running.actions === 1 ? 'it' : 'them'} first`
  return undefined
}
