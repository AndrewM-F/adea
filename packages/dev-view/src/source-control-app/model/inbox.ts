/*
 * Inbox grouping: every open pull request lands in exactly one group, tested
 * in a fixed order, and each group names the one action the row offers.
 *
 *   1. Drafts            — draft
 *   2. Needs your review — viewer requested and has not reviewed the head
 *   3. Ready to merge    — approvals met, checks passing, not behind, no conflicts, not held
 *   4. Blocked           — failing checks, changes requested, behind, conflicts, or held by GitLab
 *   5. Waiting on others — anything else that is open
 *
 * Blocked rows pick their action by first match: failing checks on an agent's
 * session branch open that session; failing checks, requested changes, or
 * conflicts open the pull request; a branch that is only behind offers
 * Update branch unless the head lives in a fork (GitHub refuses those).
 */
import { foldSearchText } from '@adea-ai/ui/lib/text'
import {
  approvalsMet,
  changesRequested,
  checksFailing,
  checksPassing,
  hasConflicts,
  heldByHost,
  isBehind,
  viewerIsRequested,
  viewerReviewedHead,
} from './status'
import type { InboxGroupId, PullRequestView, RowAction } from './types'

export type Classification = Readonly<{ group: InboxGroupId; action: RowAction }>

export function classifyPullRequest(
  pr: PullRequestView,
  viewer: string | undefined
): Classification {
  if (pr.draft) return { group: 'drafts', action: pr.session ? 'open_session' : 'open' }
  if (viewerIsRequested(pr, viewer) && !viewerReviewedHead(pr, viewer))
    return { group: 'needs_review', action: 'review' }
  const failing = checksFailing(pr.checks)
  const requested = changesRequested(pr)
  const conflicts = hasConflicts(pr)
  const behind = isBehind(pr)
  if (approvalsMet(pr) && checksPassing(pr.checks) && !behind && !conflicts)
    return heldByHost(pr)
      ? { group: 'blocked', action: 'open' }
      : { group: 'ready', action: 'merge' }
  if (failing || requested || behind || conflicts) {
    if (failing)
      return { group: 'blocked', action: pr.authorIsAgent && pr.session ? 'open_session' : 'open' }
    if (requested || conflicts) return { group: 'blocked', action: 'open' }
    return { group: 'blocked', action: pr.crossRepository ? 'open' : 'update_branch' }
  }
  return { group: 'waiting', action: 'open' }
}

/** Needs you: a review is requested of the viewer, or the viewer's own pull
 *  request is ready to merge or blocked on something they must change. */
export function needsViewer(pr: PullRequestView, viewer: string | undefined): boolean {
  if (pr.state !== 'open' || !viewer) return false
  const { group } = classifyPullRequest(pr, viewer)
  if (group === 'needs_review') return true
  const own = pr.author?.login.toLowerCase() === viewer.toLowerCase()
  return own && (group === 'ready' || group === 'blocked')
}

export type InboxGroup = Readonly<{
  id: InboxGroupId
  label: string
  hint: string
  /** Each row carries its pull request's id, so a re-grouping can keep it. */
  items: readonly Readonly<{ id: string; pr: PullRequestView; action: RowAction }>[]
}>

const GROUPS: readonly Readonly<{ id: InboxGroupId; label: string; hint: string }>[] = [
  {
    id: 'ready',
    label: 'Ready to merge',
    hint: 'Approved, checks passing, up to date with the base',
  },
  { id: 'needs_review', label: 'Needs your review', hint: 'You are a requested reviewer' },
  { id: 'blocked', label: 'Blocked', hint: 'Something has to change before these can merge' },
  { id: 'waiting', label: 'Waiting on others', hint: 'Open and waiting on someone else' },
  { id: 'drafts', label: 'Drafts', hint: 'Still being worked on' },
]

/** Group open pull requests for display. Empty groups are dropped; rows keep
 *  their incoming (most recently updated first) order. */
export function groupInbox(
  prs: readonly PullRequestView[],
  /** The viewer, or how to find it per pull request when the list mixes
   *  providers (each has its own signed-in login). */
  viewer: string | undefined | ((pr: PullRequestView) => string | undefined)
): readonly InboxGroup[] {
  const buckets = new Map<InboxGroupId, { id: string; pr: PullRequestView; action: RowAction }[]>()
  for (const pr of prs) {
    if (pr.state !== 'open') continue
    const { group, action } = classifyPullRequest(
      pr,
      typeof viewer === 'function' ? viewer(pr) : viewer
    )
    const bucket = buckets.get(group) ?? []
    bucket.push({ id: pr.id, pr, action })
    buckets.set(group, bucket)
  }
  return GROUPS.flatMap((group) => {
    const items = buckets.get(group.id)
    return items && items.length > 0 ? [{ ...group, items }] : []
  })
}

export const rowActionLabel: Record<RowAction, string> = {
  open_session: 'Open session',
  open: 'Open',
  review: 'Review',
  merge: 'Merge',
  update_branch: 'Update branch',
}

export type InboxFilter = Readonly<{
  text: string
  author?: string
  reviewer?: string
  label?: string
  agentsOnly: boolean
}>

export type InboxScope = 'inbox' | 'open' | 'merged' | 'closed'

/** What the person left a repository's list on: opening a pull request and going back keeps it. */
export type InboxView = Readonly<{
  scope: InboxScope
  filter: InboxFilter
  /** The pages of merged or closed ones shown so far. */
  historyPages: number
}>

export const emptyInboxFilter: InboxFilter = { text: '', agentsOnly: false }

/** What a search box looks for: `#12` and GitLab's `!12` name a number. */
export function searchNeedle(text: string): string {
  return foldSearchText(text.trim()).replace(/^[#!]/, '')
}

/** Whether the search over every repository looks yet: one letter matches nearly everything, but
 *  `#7` is a whole number. */
export function searchable(text: string): boolean {
  return searchNeedle(text).length > 1 || /^[#!]\d$/.test(text.trim())
}

/** Filter by title, branch, number, author, reviewer, label, or agent authorship. */
export function filterPullRequests(
  prs: readonly PullRequestView[],
  filter: InboxFilter
): readonly PullRequestView[] {
  const needle = searchNeedle(filter.text)
  return prs.filter((pr) => {
    if (filter.agentsOnly && !pr.authorIsAgent) return false
    if (filter.author && pr.author?.login !== filter.author) return false
    if (
      filter.reviewer &&
      !pr.requestedReviewers.some((r) => r.login === filter.reviewer) &&
      !pr.reviews.some((r) => r.actor.login === filter.reviewer)
    )
      return false
    if (filter.label && !pr.labels.includes(filter.label)) return false
    if (needle.length === 0) return true
    return (
      foldSearchText(pr.title).includes(needle) ||
      foldSearchText(pr.headRef).includes(needle) ||
      String(pr.number) === needle ||
      pr.headSha.startsWith(needle)
    )
  })
}

const sorted = (values: Set<string>) => [...values].toSorted((a, b) => a.localeCompare(b))

/** Distinct facet values for the filter menus, sorted. */
export function filterOptions(prs: readonly PullRequestView[]): Readonly<{
  authors: readonly string[]
  reviewers: readonly string[]
  labels: readonly string[]
}> {
  const authors = new Set<string>()
  const reviewers = new Set<string>()
  const labels = new Set<string>()
  for (const pr of prs) {
    if (pr.author) authors.add(pr.author.login)
    for (const reviewer of pr.requestedReviewers) reviewers.add(reviewer.login)
    for (const review of pr.reviews) reviewers.add(review.actor.login)
    for (const label of pr.labels) labels.add(label)
  }
  return { authors: sorted(authors), reviewers: sorted(reviewers), labels: sorted(labels) }
}
