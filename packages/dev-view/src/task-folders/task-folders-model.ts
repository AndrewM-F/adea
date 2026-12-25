/*
 * Task folders (adea#401): what the dialog shows, kept pure so it is tested without a runtime. A
 * task folder is one task over a set of worktrees, one per chosen repository of the project.
 */
import type {
  Repo,
  TaskFolder,
  TaskFolderMemberLifecycle,
  TaskFolderReview,
  TaskFolderState,
} from '@adea-ai/types/dev-runtime'

export type Chip = Readonly<{
  tone: 'neutral' | 'success' | 'warning' | 'danger' | 'info' | 'pending' | 'unknown'
  label: string
}>

/** One repository row of the New task folder form. */
export type MemberChoice = Readonly<{
  repoId: string
  name: string
  chosen: boolean
  baseRef: string
}>

/**
 * The project's git repositories as form rows, each based on its own default branch: a `master`
 * repository starts from `master`, never a guessed `main` it does not have (adea#401). A record
 * that names no default starts from what its checkout has out (`HEAD`).
 */
export function memberChoices(repos: readonly Repo[]): readonly MemberChoice[] {
  return repos
    .filter((repo) => repo.kind === 'git')
    .map((repo) => ({
      repoId: repo.id,
      name: repoName(repo.canonicalRoot),
      // A single repository is the whole task; with more, the user picks.
      chosen: repos.length === 1,
      baseRef: defaultBase(repo.defaultRef),
    }))
    .toSorted((a, b) => a.name.localeCompare(b.name))
}

/** A default ref as the branch name the form shows (`refs/heads/master` is `master`). */
export function defaultBase(defaultRef: string | undefined): string {
  const ref = defaultRef?.trim() ?? ''
  if (ref.startsWith('refs/heads/')) return ref.slice('refs/heads/'.length) || 'HEAD'
  return ref || 'HEAD'
}

/** A checkout's folder name, on POSIX and Windows. */
export function repoName(canonicalRoot: string): string {
  return canonicalRoot.split(/[\\/]/).findLast((segment) => segment !== '') ?? canonicalRoot
}

/** Why the form cannot be previewed yet, or undefined. */
export function formProblem(
  taskName: string,
  choices: readonly MemberChoice[]
): string | undefined {
  if (taskName.trim().length === 0) return 'Name the task.'
  const chosen = choices.filter((choice) => choice.chosen)
  if (chosen.length === 0) return 'Choose at least one repository.'
  if (chosen.some((choice) => choice.baseRef.trim().length === 0))
    return 'Every chosen repository needs a base branch.'
  return undefined
}

export function folderChip(state: TaskFolderState): Chip {
  switch (state) {
    case 'ready':
      return { tone: 'success', label: 'Ready' }
    case 'creating':
      return { tone: 'pending', label: 'Creating' }
    case 'failed':
      return { tone: 'danger', label: 'Needs attention' }
    case 'archived':
      return { tone: 'neutral', label: 'Archived' }
    case 'removed':
      return { tone: 'neutral', label: 'Removed' }
  }
}

export function memberChip(lifecycle: TaskFolderMemberLifecycle): Chip {
  switch (lifecycle) {
    case 'ready':
      return { tone: 'success', label: 'Ready' }
    case 'creating':
      return { tone: 'pending', label: 'Creating' }
    case 'archived':
      return { tone: 'neutral', label: 'Archived' }
    case 'failed':
      return { tone: 'danger', label: 'Failed' }
    case 'removed':
      return { tone: 'neutral', label: 'Removed' }
    case 'missing':
      return { tone: 'warning', label: 'Missing' }
    case 'other':
      return { tone: 'unknown', label: 'Busy' }
  }
}

/** A member's change against its base, as one short line. */
export function diffLabel(member: TaskFolderReview['members'][number]): string {
  if (!member.available) return 'Not available'
  if (member.filesChanged === 0) return 'No changes'
  const files = member.filesChanged === 1 ? '1 file' : `${member.filesChanged} files`
  return `+${member.added} −${member.removed} · ${files}`
}

/** The whole task's change: every member's lines and files added up. */
export function reviewTotals(review: TaskFolderReview): Readonly<{
  added: number
  removed: number
  filesChanged: number
  changedMembers: number
}> {
  let added = 0
  let removed = 0
  let filesChanged = 0
  let changedMembers = 0
  for (const member of review.members) {
    if (!member.available) continue
    added += member.added
    removed += member.removed
    filesChanged += member.filesChanged
    if (member.filesChanged > 0) changedMembers += 1
  }
  return { added, removed, filesChanged, changedMembers }
}

/**
 * The branch a member's pull or merge request targets: its base ref as a branch name
 * (`origin/main` and `refs/heads/main` are `main`). A commit, a tag or `HEAD` (a repository with no
 * known default branch) names no branch to target.
 */
export function pullRequestBase(baseRef: string): string | undefined {
  const ref = baseRef.trim()
  if (ref === 'HEAD' || /^[0-9a-f]{7,64}$/.test(ref) || ref.startsWith('refs/tags/'))
    return undefined
  if (ref.startsWith('refs/heads/')) return ref.slice('refs/heads/'.length) || undefined
  const remote = /^refs\/remotes\/[^/]+\/(.+)$/.exec(ref)
  if (remote) return remote[1]
  const origin = /^(?:origin|upstream)\/(.+)$/.exec(ref)
  return origin ? origin[1] : ref || undefined
}

/** The request body every member's draft carries: the task, and the rest of its set. */
export function pullRequestBody(folder: TaskFolder, relativePath: string): string {
  const others = folder.members
    .filter((member) => member.relativePath !== relativePath)
    .map((member) => `- ${member.relativePath}`)
  return others.length === 0
    ? `Task: ${folder.taskName}`
    : [`Task: ${folder.taskName}`, '', 'Changed together with:', ...others].join('\n')
}

/** What the remove preview says about one member's blockers, in plain words. */
export function blockerSentence(blocker: Readonly<{ code: string; detail: string }>): string {
  switch (blocker.code) {
    case 'dirty':
      return blocker.detail.includes('untracked')
        ? 'Untracked files would be lost.'
        : 'Uncommitted changes would be lost.'
    case 'conflicted':
      return 'A merge is unresolved.'
    case 'leased':
      return 'A session or terminal is still using it.'
    case 'nested_worktree':
      return 'Another worktree is inside it.'
    default:
      return `${blocker.detail.charAt(0).toUpperCase()}${blocker.detail.slice(1)}.`
  }
}
