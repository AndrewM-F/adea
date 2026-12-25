/*
 * Remote source-control model (#423): pure presentation helpers for the
 * GitHub pane sections — PR/check state summaries, ahead/behind labels, and
 * the bounded plain-text treatment of untrusted provider content (PR bodies,
 * check names, error text). Pure data work, no transport.
 */
import type { GitHubCheck, GitHubPullRequest } from '@adea-ai/types/dev-runtime'

export type CheckSummary = Readonly<{
  total: number
  succeeded: number
  failed: number
  pending: number
  skipped: number
}>

/** Aggregate a checks page into the concise state the sidebar card shows. */
export function summarizeChecks(checks: readonly GitHubCheck[]): CheckSummary {
  let succeeded = 0
  let failed = 0
  let pending = 0
  let skipped = 0
  for (const check of checks) {
    if (check.status !== 'completed') {
      pending += 1
      continue
    }
    switch (check.conclusion) {
      case 'success':
      case 'neutral':
        succeeded += 1
        break
      case 'skipped':
        skipped += 1
        break
      case undefined:
        pending += 1
        break
      default:
        failed += 1
    }
  }
  return { total: checks.length, succeeded, failed, pending, skipped }
}

/** `3/4 checks` style summary line; empty when no checks exist. */
export function checksLabel(summary: CheckSummary): string {
  if (summary.total === 0) return 'no checks'
  const parts = [`${summary.succeeded}/${summary.total} checks`]
  if (summary.failed > 0) parts.push(`${summary.failed} failed`)
  if (summary.pending > 0) parts.push(`${summary.pending} pending`)
  return parts.join(', ')
}

const conclusionLabel: Readonly<Record<NonNullable<GitHubCheck['conclusion']>, string>> = {
  success: 'Passed',
  failure: 'Failed',
  neutral: 'Neutral',
  cancelled: 'Cancelled',
  skipped: 'Skipped',
  timed_out: 'Timed out',
  action_required: 'Action required',
  stale: 'Stale',
}

/** One check's state as a word ("Running", "Timed out"), never the raw
 *  provider enum such as `in_progress`. */
export function checkStateLabel(check: Pick<GitHubCheck, 'status' | 'conclusion'>): string {
  if (check.status === 'queued') return 'Queued'
  if (check.status === 'in_progress') return 'Running'
  return check.conclusion ? conclusionLabel[check.conclusion] : 'Completed'
}

export function pullRequestStateLabel(pr: Pick<GitHubPullRequest, 'state' | 'draft'>): string {
  if (pr.state === 'merged') return 'merged'
  if (pr.state === 'closed') return 'closed'
  return pr.draft ? 'draft' : 'open'
}

export function aheadBehindLabel(aheadBehind: { ahead: number; behind: number }): string {
  if (aheadBehind.ahead === 0 && aheadBehind.behind === 0) return 'up to date with base'
  const parts: string[] = []
  if (aheadBehind.ahead > 0) parts.push(`${aheadBehind.ahead} ahead`)
  if (aheadBehind.behind > 0) parts.push(`${aheadBehind.behind} behind`)
  return parts.join(', ') + ' base'
}

/** Human label for the review decision field; absent means no reviews yet. */
export function reviewDecisionLabel(
  decision: GitHubPullRequest['reviewDecision']
): string | undefined {
  switch (decision) {
    case 'approved':
      return 'approved'
    case 'changes_requested':
      return 'changes requested'
    case 'review_required':
      return 'review required'
    default:
      return undefined
  }
}

/** A pane notice in sentence case: provider and runtime messages arrive as
 *  lowercase fragments ("the worktree is dirty"). */
export function sentenceCase(message: string): string {
  const text = message.trim()
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : text
}

/** Untrusted provider content (PR titles/bodies, check names, error text) is
 *  bounded plain text: control characters are stripped and the length capped.
 *  The pane renders it through Solid text nodes, so it can never become HTML
 *  or a command — this helper only keeps it short and printable. */
export function truncateUntrusted(text: string, budget = 200): string {
  // oxlint-disable-next-line no-control-regex -- stripping provider control characters is intentional
  const printable = text.replace(/[\u0000-\u001f\u007f]/g, ' ').trim()
  return printable.length > budget ? `${printable.slice(0, budget - 1)}…` : printable
}

/** Shown when GitHub actions are refused because this device has no GitHub CLI or no signed-in
 *  GitHub CLI. Local source control (stage, commit, history) never needs it. */
export const githubNotConnectedNotice =
  'GitHub isn’t connected. Install the GitHub CLI (gh) and run gh auth login to push or open PRs.'

/** The GitLab twin: merge requests need a signed-in GitLab CLI. Push is a plain `git push` and
 *  never needs it. */
export const gitlabNotConnectedNotice =
  'GitLab isn’t connected. Install the GitLab CLI (glab) and run glab auth login to open merge requests.'

export type RemoteProvider = 'github' | 'gitlab'

/** The words each forge uses: GitHub pull requests, GitLab merge requests. */
export const remoteWords = {
  github: {
    section: 'Pull request',
    noun: 'pull request',
    mark: '#',
    create: 'Create draft PR',
    createLong: 'Create draft pull request',
    update: 'Update branch',
    confirmUpdate: 'Confirm update',
  },
  gitlab: {
    section: 'Merge request',
    noun: 'merge request',
    mark: '!',
    create: 'Create draft MR',
    createLong: 'Create draft merge request',
    update: 'Rebase branch',
    confirmUpdate: 'Confirm rebase',
  },
} as const satisfies Record<RemoteProvider, Record<string, string>>

/** The forge disowns the repository's remote: another host, a URL it can't read as a project,
 *  or no usable origin remote. Its features stay hidden rather than showing an error. */
export function isRemoteElsewhere(reply: unknown): boolean {
  const error = (reply as { error?: { code?: string; message?: string } })?.error
  if (error?.code === 'remote_host_untrusted' || error?.code === 'unsupported_capability')
    return true
  return (
    (error?.code === 'invalid_state' || error?.code === 'identity_mismatch') &&
    /\bremote\b/i.test(error.message ?? '')
  )
}

export function describeError(reply: unknown, forge: RemoteProvider | 'git' = 'git'): string {
  const error = reply as { error?: { code?: string; message?: string } }
  const code = error?.error?.code ?? 'error'
  // The forge CLI is optional: a device without `gh`/`glab`, or without a signed-in one, says so
  // plainly, not with the CLI's own text. A plain git push needs neither.
  if (forge !== 'git' && (code === 'unauthenticated' || code === 'capability_unavailable'))
    return forge === 'gitlab' ? gitlabNotConnectedNotice : githubNotConnectedNotice
  const message = error?.error?.message ?? 'Something went wrong'
  // git's own words for the two refusals a person meets most run past the notice's end, before
  // the part that says what to do.
  if (/index\.lock': File exists/.test(message))
    return 'Another git command is running here. Try again when it is done.'
  if (code === 'remote_changed' && /\((?:fetch first|non-fast-forward)\)/.test(message))
    return 'The remote branch has commits this one does not. Pull them first, then push again.'
  // The rest of a refused push arrives as git's whole output, remote address included.
  if (code === 'branch_protected')
    return 'This branch is protected on the remote. Push another branch and ask for it to be merged.'
  if (code === 'auth_required')
    return 'The remote did not accept this machine’s sign-in. Sign in to it with Git, then try again.'
  const said = /(?:^|\n)\s*(?:fatal|error|remote): (.+)/i.exec(message)?.[1]
  if (code === 'remote_unavailable' && said)
    return `Git could not reach the remote: ${truncateUntrusted(said)}`
  if (code === 'remote_changed' && /\[(?:remote )?rejected\]/.test(message))
    return 'The remote refused this push. Its rules may not allow it.'
  // The message only: a raw error code means nothing to a person reading the pane.
  return truncateUntrusted(message)
}
