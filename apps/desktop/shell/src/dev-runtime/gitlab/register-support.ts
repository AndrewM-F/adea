// GitLab provider for the source control app.
//
// Serves the `dev.gitlab.*` mirror of the GitHub collaboration contract:
// identical request bodies and the shared review DTOs, so the app's screens
// work unchanged against a GitLab project. Merge requests map to pull
// requests, pipelines and their jobs to checks, discussions to threads.
//
// Auth is the user's `glab` CLI context (its per-host credential store):
// Adea stores no GitLab token. Request bodies with user text ride glab's
// stdin (`glab api --input -`), never argv; GitLab responses are untrusted
// input decoded through narrow guards. Merge, auto-merge, branch rebase and
// PR updates are plan/commit pairs that bind the head SHA (or the read
// model's version) and re-prove it at commit time. What GitLab cannot do in
// this contract — updating a branch with a merge commit, requesting changes
// as a review verdict, or team reviewers — is refused with a typed
// `unsupported_capability`, and the app hides those actions.
import { createHash } from 'node:crypto'

import type {
  DevError,
  GitHubActor,
  GitHubChangedFile,
  GitHubCheck,
  GitHubCheckRollup,
  GitHubCheckRollupState,
  GitHubLatestReview,
  GitHubMergeMethod,
  GitHubPullRequestSummary,
  GitHubTimelineItem,
  Scope,
} from '../../../../../../packages/types/src/dev-runtime'
import type { ChannelAuthority } from '../channel/authority'
import type { ConnectionsRuntime } from '../connections/register'
import { gitChildEnv, resolveCliExecutable } from '../worktrees/git-run'
import { BODY_MAX, PATCH_MAX, cleanText } from '../github/graphql'
import {
  arr,
  avatarUrl,
  gitSha,
  isoTimestamp,
  num,
  obj,
  optStr,
  requiredIsoTimestamp,
  str,
} from '../github/untrusted'
import { withTelemetryOptOut } from '../../telemetry-opt-out'
import { devError } from '../dev-error'

export const DEFAULT_HOST = 'gitlab.com'
export const PLAN_TTL_MS = 10 * 60_000
export const CACHE_TTL_MS = 30_000
/** Slow-changing account/project metadata stays warm across project switches. */
export const METADATA_CACHE_TTL_MS = 5 * 60_000
/** Repo listings, open MR lists, branches, labels, members, and default-branch heads. */
export const LIST_CACHE_TTL_MS = 2 * 60_000
/** Bounding concurrent glab processes per host avoids tripping GitLab's burst limiter. */
export const MAX_CONCURRENT_PER_HOST = 2
const RATE_LIMIT_DEFAULT_RETRY_SEC = 30
const RATE_LIMIT_MAX_RETRY_SEC = 120
export const READ_BUDGET = 4 * 1024 * 1024
export const LOG_READ_BUDGET = 32 * 1024 * 1024
export const LOG_TAIL_MAX = 524_288
export const TITLE_MAX = 256
export const MR_ID_PATTERN =
  /^gl:((?:[A-Za-z0-9._-]{1,100})(?:\/[A-Za-z0-9._-]{1,100}){1,19})!(\d{1,9})$/
const PATH_SEGMENT = /^[A-Za-z0-9._-]{1,100}$/
export const LOGIN_PATTERN = /^[A-Za-z0-9_.-]{1,255}$/
/** The prefixes GitLab reads as a draft, repeated or not. */
const DRAFT_PREFIX = /^\s*(?:(?:\[draft\]|\(draft\)|draft:)\s*)+/i

export function iso(at: number): string {
  return new Date(at).toISOString()
}

export function digestOf(facts: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify(facts), 'utf8').digest('hex')
}

export function encodeCursor(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64url')
}

/** GitLab global ids (`gid://gitlab/Ci::Build/123`) to their trailing id. */
export function gidTail(value: unknown, path: string): string {
  const text = str(value, path, 256)
  return text.slice(text.lastIndexOf('/') + 1)
}

export function redact(text: string): string {
  return text
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^\s/@]+)@/gi, '$1<redacted>@')
    .replace(/glpat-[A-Za-z0-9_-]+/g, '<redacted>')
}

/** Extract a retry-after window in seconds from glab's 429 stderr, bounded to [1, 120]s. */
export function parseRetryAfterSeconds(stderr: string): number {
  const match = /(?:retry\s+after|retry-after:?)\s*(\d+)\s*s?/i.exec(stderr)
  if (!match) return RATE_LIMIT_DEFAULT_RETRY_SEC
  const seconds = Number(match[1])
  if (!Number.isFinite(seconds) || seconds < 1) return 1
  return Math.min(seconds, RATE_LIMIT_MAX_RETRY_SEC)
}

// ─── glab transport ─────────────────────────────────────────────────────────

export type GlabRunResult = Readonly<{
  stdout: string
  stderr: string
  exitCode: number
  spawnCode?: 'capability_unavailable'
}>

export type GlabRunner = (
  args: readonly string[],
  options?: {
    timeoutMs?: number
    maxOutputBytes?: number
    stdin?: string
    /** Workspace-connection token env for this one child (ADR 0012). */
    env?: Readonly<Record<string, string>>
  }
) => Promise<GlabRunResult>

/** Bounded, argv-only glab runner; glab resolves credentials from its own
 *  host-scoped configuration, so no token passes through argv or env. The
 *  executable goes through the shared CLI resolver: launchd's PATH hides
 *  Homebrew installs from a Dock-launched app. */
export const defaultRunGlab: GlabRunner = async (args, options) => {
  let proc: Bun.Subprocess<'ignore' | Uint8Array, 'pipe', 'pipe'>
  try {
    proc = Bun.spawn([resolveCliExecutable('glab') ?? 'glab', ...args], {
      env: withTelemetryOptOut({
        ...gitChildEnv(),
        GLAB_NO_PROMPT: '1',
        NO_COLOR: '1',
        ...options?.env,
      }),
      stdin: options?.stdin !== undefined ? new TextEncoder().encode(options.stdin) : 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    })
  } catch {
    return {
      stdout: '',
      stderr: 'the glab CLI is not installed on this machine',
      exitCode: 127,
      spawnCode: 'capability_unavailable',
    }
  }
  const timer = setTimeout(() => proc.kill(), options?.timeoutMs ?? 60_000)
  const budget = options?.maxOutputBytes ?? READ_BUDGET
  const read = async (stream: ReadableStream<Uint8Array>): Promise<string> => {
    const decoder = new TextDecoder('utf-8', { fatal: false })
    let total = 0
    let text = ''
    for await (const chunk of stream) {
      total += chunk.byteLength
      if (total > budget) {
        proc.kill()
        throw devError('limit_exceeded', 'glab output exceeded its budget')
      }
      text += decoder.decode(chunk, { stream: true })
    }
    return text + decoder.decode()
  }
  const [stdout, stderr, exitCode] = await Promise.all([
    read(proc.stdout),
    read(proc.stderr),
    proc.exited,
  ])
  clearTimeout(timer)
  return { stdout, stderr, exitCode }
}

// ─── Remote parsing ─────────────────────────────────────────────────────────

export type ParsedGitLabRemote = Readonly<{ host: string; fullPath: string }>

/** Parse a GitLab remote (https, ssh, or scp-like) into its host and full
 *  project path (nested groups kept). Hosts outside the trust list refuse. */
export function parseGitLabRemote(
  rawUrl: string,
  trustedHosts: readonly string[]
): ParsedGitLabRemote {
  const trimmed = rawUrl.trim()
  // oxlint-disable-next-line no-control-regex -- refusing control characters in a remote is intentional
  if (trimmed.length === 0 || trimmed.length > 1024 || /[\s\u0000-\u001f]/.test(trimmed))
    throw devError('identity_mismatch', 'the remote URL is not a GitLab project URL')
  let host: string
  let path: string
  const scp = /^(?:[A-Za-z0-9._-]+@)?([A-Za-z0-9.-]+):(?!\/\/)(.+)$/.exec(trimmed)
  if (scp) {
    host = scp[1]!.toLowerCase()
    path = scp[2]!.replace(/^\/+/, '')
  } else {
    let url: URL
    try {
      url = new URL(trimmed)
    } catch {
      throw devError('identity_mismatch', 'the remote URL is not a GitLab project URL')
    }
    if (!['https:', 'ssh:', 'git:', 'http:'].includes(url.protocol))
      throw devError('identity_mismatch', 'the remote URL scheme is not supported')
    host = url.hostname.toLowerCase()
    path = url.pathname.replace(/^\/+/, '')
    // GitLab's SSH address on port 443, for networks that block port 22.
    if (url.protocol === 'ssh:' && host === 'altssh.gitlab.com') host = 'gitlab.com'
  }
  const segments = path
    .replace(/\/+$/, '')
    .replace(/\.git$/, '')
    .split('/')
  if (
    segments.length < 2 ||
    segments.length > 20 ||
    segments.some((segment) => !PATH_SEGMENT.test(segment) || segment === '.' || segment === '..')
  )
    throw devError('identity_mismatch', 'the remote URL does not name a GitLab project')
  if (!trustedHosts.includes(host))
    throw devError(
      'remote_host_untrusted',
      `host ${host} is not trusted for GitLab operations; trust it explicitly before use`
    )
  return { host, fullPath: segments.join('/') }
}

// ─── GraphQL documents ──────────────────────────────────────────────────────

const ACTOR = 'username name bot avatarUrl'

const MR_FIELDS = `
  id iid title webUrl state draft
  author { ${ACTOR} }
  sourceBranch targetBranch diffHeadSha sourceProjectId targetProjectId
  diffRefs { startSha }
  labels { nodes { title } }
  assignees { nodes { ${ACTOR} } }
  reviewers { nodes { ${ACTOR} mergeRequestInteraction { reviewState approved } } }
  approvedBy { nodes { ${ACTOR} } }
  approved approvalsLeft approvalsRequired
  detailedMergeStatus conflicts shouldBeRebased
  autoMergeEnabled squashOnMerge mergeUser { username }
  diffStatsSummary { additions deletions fileCount }
  commitCount
  headPipeline { status jobs(retried: false, first: 100) { nodes { status allowFailure } } }
  userPermissions { pushToSourceBranch }
  createdAt updatedAt mergedAt closedAt`

export const MR_LIST_QUERY = `query($path: ID!, $state: MergeRequestState, $first: Int!, $after: String) {
  project(fullPath: $path) {
    mergeRequests(state: $state, first: $first, after: $after, sort: UPDATED_DESC) {
      pageInfo { hasNextPage endCursor }
      nodes { ${MR_FIELDS} }
    }
  }
}`

export const MR_QUERY = `query($path: ID!, $iid: String!) {
  project(fullPath: $path) { mergeRequest(iid: $iid) { ${MR_FIELDS} description } }
}`

export const DISCUSSIONS_QUERY = `query($path: ID!, $iid: String!, $after: String) {
  project(fullPath: $path) {
    mergeRequest(iid: $iid) {
      diffHeadSha
      discussions(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id resolved resolvable
          notes(first: 100) { pageInfo { hasNextPage } nodes { id body system createdAt author { ${ACTOR} } position { newPath oldPath newLine oldLine diffRefs { headSha } } } }
        }
      }
    }
  }
}`

export const COMMITS_QUERY = `query($path: ID!, $iid: String!, $first: Int!, $after: String) {
  project(fullPath: $path) {
    mergeRequest(iid: $iid) {
      diffHeadSha
      headPipeline { status }
      commits(first: $first, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { sha title authoredDate author { username } authorName }
      }
    }
  }
}`

/** `retried: false`: without it GitLab also lists every superseded attempt of a retried job. */
const JOBS = `jobs(retried: false, first: $first, after: $after) { pageInfo { hasNextPage endCursor } nodes { id name status allowFailure startedAt finishedAt webPath failureMessage stage { name } } }`

export const HEAD_JOBS_QUERY = `query($path: ID!, $iid: String!, $first: Int!, $after: String) {
  project(fullPath: $path) { mergeRequest(iid: $iid) { diffHeadSha headPipeline { ${JOBS} } } }
}`

export const SHA_JOBS_QUERY = `query($path: ID!, $sha: String!, $first: Int!, $after: String) {
  project(fullPath: $path) { pipelines(sha: $sha, first: 1) { nodes { ${JOBS} } } }
}`

export const REF_PIPELINE_QUERY = `query($path: ID!, $ref: String!) {
  project(fullPath: $path) { pipelines(ref: $ref, first: 1) { nodes { status } } }
}`

export const LABELS_QUERY = `query($path: ID!, $after: String) {
  project(fullPath: $path) { labels(first: 100, after: $after, includeAncestorGroups: true) {
    pageInfo { hasNextPage endCursor } nodes { title color description } } }
}`

export const MEMBERS_QUERY = `query($path: ID!, $search: String, $first: Int!) {
  project(fullPath: $path) { projectMembers(first: $first, search: $search) { nodes { user { ${ACTOR} } } } }
}`

// ─── Mapping ────────────────────────────────────────────────────────────────

export function actorOf(value: unknown, path: string): GitHubActor | undefined {
  if (value === null || value === undefined) return undefined
  const item = obj(value, path)
  const login = str(item.username, `${path}.username`, 255)
  if (!login) return undefined
  const name = optStr(item.name, `${path}.name`, 256)
  // Uploaded GitLab avatars arrive host-relative; gravatars arrive absolute.
  const avatar = avatarUrl(item.avatarUrl ?? item.avatar_url, DEFAULT_HOST)
  return {
    login,
    kind: item.bot === true ? 'bot' : 'user',
    ...(name ? { name } : {}),
    ...(avatar ? { avatarUrl: avatar } : {}),
  }
}

export function nodes(value: unknown, path: string): readonly unknown[] {
  if (value === null || value === undefined) return []
  return arr(obj(value, path).nodes ?? [], `${path}.nodes`).filter((entry) => entry !== null)
}

export function bounded(value: unknown, path: string, max: number): string {
  if (value === null || value === undefined) return ''
  return cleanText(str(value, path, 16 * 1024 * 1024), max).text
}

const PIPELINE_STATE: Record<string, GitHubCheckRollupState> = {
  SUCCESS: 'success',
  FAILED: 'failure',
  CANCELED: 'failure',
  CANCELING: 'failure',
  RUNNING: 'pending',
  PENDING: 'pending',
  CREATED: 'pending',
  WAITING_FOR_RESOURCE: 'pending',
  WAITING_FOR_CALLBACK: 'pending',
  PREPARING: 'pending',
  SCHEDULED: 'pending',
  MANUAL: 'pending',
  SKIPPED: 'none',
}

export function pipelineState(value: unknown): GitHubCheckRollupState {
  if (typeof value !== 'string') return 'none'
  return PIPELINE_STATE[value.toUpperCase()] ?? 'none'
}

function jobBucket(
  status: string,
  allowFailure: boolean
): keyof Omit<GitHubCheckRollup, 'state' | 'total'> {
  switch (status.toUpperCase()) {
    case 'SUCCESS':
      return 'passing'
    // GitLab passes a pipeline whose failed or canceled jobs were all allowed to fail.
    case 'FAILED':
    case 'CANCELED':
    case 'CANCELING':
      return allowFailure ? 'passing' : 'failing'
    case 'SKIPPED':
    case 'MANUAL':
      return 'skipped'
    default:
      return 'running'
  }
}

function rollupOf(pipeline: unknown, path: string): GitHubCheckRollup {
  const counts = { passing: 0, failing: 0, running: 0, skipped: 0 }
  if (pipeline === null || pipeline === undefined) return { state: 'none', ...counts, total: 0 }
  const item = obj(pipeline, path)
  for (const [index, entry] of nodes(item.jobs, `${path}.jobs`).entries()) {
    const job = obj(entry, `${path}.jobs[${index}]`)
    counts[
      jobBucket(str(job.status, `${path}.jobs[${index}].status`, 64), job.allowFailure === true)
    ] += 1
  }
  const total = counts.passing + counts.failing + counts.running + counts.skipped
  return { state: pipelineState(item.status), ...counts, total }
}

/** GitLab's detailed merge statuses that are not a refusal. Every other one, including any GitLab
 *  adds, names a rule that is not met yet, so it reads as blocked. */
const MERGE_STATE: Record<string, GitHubPullRequestSummary['mergeState']> = {
  MERGEABLE: 'clean',
  NEED_REBASE: 'behind',
  CONFLICT: 'dirty',
  BROKEN_STATUS: 'dirty',
  DRAFT_STATUS: 'draft',

  NOT_OPEN: 'unknown',
  CHECKING: 'unknown',
  UNCHECKED: 'unknown',
  PREPARING: 'unknown',
  APPROVALS_SYNCING: 'unknown',
}

export type ProjectSettings = Readonly<{
  mergeMethods: readonly GitHubMergeMethod[]
  defaultBranch: string
}>

/** The target branch commit the merge request's diff starts from, as
 *  decoration: a missing or malformed sha is omitted. */
function baseShaOf(refs: unknown): { baseSha?: string } {
  if (typeof refs !== 'object' || refs === null) return {}
  const start = (refs as Record<string, unknown>).startSha
  return typeof start === 'string' && /^[0-9a-f]{40}$/.test(start) ? { baseSha: start } : {}
}

export function settingsFromProject(payload: unknown): ProjectSettings {
  const item = obj(payload, 'project')
  const method = optStr(item.merge_method, 'project.merge_method', 32) ?? 'merge'
  const squash = optStr(item.squash_option, 'project.squash_option', 32) ?? 'default_off'
  const base: GitHubMergeMethod = method === 'merge' ? 'merge' : 'rebase'
  const methods: GitHubMergeMethod[] =
    squash === 'always' ? ['squash'] : squash === 'never' ? [base] : [base, 'squash']
  return {
    mergeMethods: methods,
    defaultBranch: optStr(item.default_branch, 'project.default_branch', 256) ?? 'main',
  }
}

/** A merge request's title without GitLab's draft prefix; the flag says it. */
export function displayTitle(title: string): string {
  return title.replace(DRAFT_PREFIX, '')
}

export function mapMergeRequest(
  value: unknown,
  path: string,
  context: Readonly<{
    fullPath: string
    repoId: string
    settings: ProjectSettings
    observedAt: string
    withBody: boolean
  }>
): GitHubPullRequestSummary | undefined {
  const item = obj(value, path)
  if (item.diffHeadSha === null || item.diffHeadSha === undefined) return undefined
  const iid = Number(str(item.iid, `${path}.iid`, 12))
  if (!Number.isSafeInteger(iid) || iid < 1) return undefined
  const stateText = str(item.state, `${path}.state`, 32)
  const state = stateText === 'merged' ? 'merged' : stateText === 'opened' ? 'open' : 'closed'
  const author = actorOf(item.author, `${path}.author`)
  const approvedBy = nodes(item.approvedBy, `${path}.approvedBy`).flatMap((entry, index) => {
    const actor = actorOf(entry, `${path}.approvedBy[${index}]`)
    return actor ? [actor] : []
  })
  const reviews: GitHubLatestReview[] = approvedBy.map((actor) => ({ actor, state: 'approved' }))
  const approvedLogins = new Set(approvedBy.map((approver) => approver.login))
  const requested: GitHubActor[] = []
  for (const [index, entry] of nodes(item.reviewers, `${path}.reviewers`).entries()) {
    const actor = actorOf(entry, `${path}.reviewers[${index}]`)
    if (!actor) continue
    const interaction = obj(entry, `${path}.reviewers[${index}]`).mergeRequestInteraction
    const reviewState =
      interaction && typeof obj(interaction, 'interaction').reviewState === 'string'
        ? String(obj(interaction, 'interaction').reviewState)
        : 'UNREVIEWED'
    if (approvedLogins.has(actor.login)) continue
    if (reviewState === 'REQUESTED_CHANGES') reviews.push({ actor, state: 'changes_requested' })
    else if (reviewState === 'REVIEWED') reviews.push({ actor, state: 'commented' })
    else requested.push(actor)
  }
  const approvalsLeft = typeof item.approvalsLeft === 'number' ? item.approvalsLeft : 0
  const approvalsRequired = typeof item.approvalsRequired === 'number' ? item.approvalsRequired : 0
  const reviewDecision = reviews.some((review) => review.state === 'changes_requested')
    ? 'changes_requested'
    : approvalsRequired > 0 && approvalsLeft === 0
      ? 'approved'
      : approvalsRequired > 0
        ? 'review_required'
        : undefined
  const detailed =
    optStr(item.detailedMergeStatus, `${path}.detailedMergeStatus`, 64) ?? 'UNCHECKED'
  const conflicts = item.conflicts === true
  const stats = item.diffStatsSummary ? obj(item.diffStatsSummary, `${path}.diffStatsSummary`) : {}
  const pushable = item.userPermissions
    ? obj(item.userPermissions, `${path}.userPermissions`).pushToSourceBranch === true
    : false
  const mergeUser = item.mergeUser
    ? optStr(obj(item.mergeUser, `${path}.mergeUser`).username, 'mergeUser.username', 255)
    : undefined
  const mergedAt = isoTimestamp(item.mergedAt, `${path}.mergedAt`)
  const closedAt = isoTimestamp(item.closedAt, `${path}.closedAt`)
  let mergeState = MERGE_STATE[detailed] ?? 'blocked'
  if (item.shouldBeRebased === true && mergeState !== 'dirty') mergeState = 'behind'
  return {
    id: `gl:${context.fullPath}!${iid}`,
    repoId: context.repoId,
    number: iid,
    title: displayTitle(bounded(item.title, `${path}.title`, 1024)),
    url: str(item.webUrl, `${path}.webUrl`, 512),
    state,
    draft: item.draft === true,
    ...(author ? { author } : {}),
    headRef: str(item.sourceBranch, `${path}.sourceBranch`, 512),
    headSha: gitSha(item.diffHeadSha, `${path}.diffHeadSha`),
    baseRef: str(item.targetBranch, `${path}.targetBranch`, 512),
    ...baseShaOf(item.diffRefs),
    crossRepository: String(item.sourceProjectId) !== String(item.targetProjectId),
    additions: typeof stats.additions === 'number' ? stats.additions : 0,
    deletions: typeof stats.deletions === 'number' ? stats.deletions : 0,
    changedFiles: typeof stats.fileCount === 'number' ? stats.fileCount : 0,
    commitCount: typeof item.commitCount === 'number' ? item.commitCount : 0,
    labels: nodes(item.labels, `${path}.labels`).map((entry, index) =>
      bounded(obj(entry, `${path}.labels[${index}]`).title, `${path}.labels[${index}].title`, 256)
    ),
    assignees: nodes(item.assignees, `${path}.assignees`).flatMap((entry, index) => {
      const actor = actorOf(entry, `${path}.assignees[${index}]`)
      return actor ? [actor] : []
    }),
    requestedReviewers: requested,
    reviews,
    ...(reviewDecision ? { reviewDecision } : {}),
    ...(Number.isSafeInteger(item.approvalsRequired) && approvalsRequired >= 0
      ? { requiredApprovals: Math.min(approvalsRequired, 100) }
      : {}),
    // Whether it applies cleanly, as on GitHub: an unmet rule is the merge state's to say.
    mergeable: conflicts
      ? 'conflicting'
      : (MERGE_STATE[detailed] ?? 'blocked') === 'unknown'
        ? 'unknown'
        : 'mergeable',
    mergeState,
    checks: rollupOf(item.headPipeline, `${path}.headPipeline`),
    ...(item.autoMergeEnabled === true
      ? {
          autoMerge: {
            method:
              item.squashOnMerge === true
                ? 'squash'
                : (context.settings.mergeMethods[0] ?? 'merge'),
            ...(mergeUser ? { enabledBy: mergeUser } : {}),
          },
        }
      : {}),
    mergeMethods: context.settings.mergeMethods,
    autoMergeAllowed: true,
    viewerCanUpdateBranch: pushable,
    linkedIssues: [],
    ...(context.withBody
      ? { body: bounded(item.description, `${path}.description`, BODY_MAX) }
      : {}),
    createdAt: requiredIsoTimestamp(item.createdAt, `${path}.createdAt`),
    updatedAt: requiredIsoTimestamp(item.updatedAt, `${path}.updatedAt`),
    ...(mergedAt ? { mergedAt } : {}),
    ...(closedAt ? { closedAt } : {}),
    observedAt: context.observedAt,
  }
}

const SYSTEM_EVENTS: readonly [RegExp, Extract<GitHubTimelineItem, { kind: 'event' }>['event']][] =
  [
    [/^merged\b/i, 'merged'],
    [/^closed\b/i, 'closed'],
    [/^reopened\b/i, 'reopened'],
    [/marked this merge request as \**ready\**/i, 'ready_for_review'],
    [/marked this merge request as \**draft\**/i, 'converted_to_draft'],
    [/^requested review from/i, 'review_requested'],
    [/^changed target branch from/i, 'base_ref_changed'],
    [/^force-pushed\b/i, 'head_ref_force_pushed'],
  ]

/** Map GitLab discussions to timeline items: diff-anchored discussions are
 *  threads, other notes are comments, and recognised system notes become
 *  lifecycle events or approval reviews. Other system notes are skipped.
 *  GitLab moves a thread's position to each new version while its line is
 *  still there, so one still on another head than `headSha` is outdated. */
export function mapDiscussions(
  value: readonly unknown[],
  headSha: string | undefined
): GitHubTimelineItem[] {
  const items: GitHubTimelineItem[] = []
  for (const [index, entry] of value.entries()) {
    const at = `discussions[${index}]`
    const discussion = obj(entry, at)
    const id = gidTail(discussion.id, `${at}.id`)
    const notes = nodes(discussion.notes, `${at}.notes`).map((note, noteIndex) =>
      obj(note, `${at}.notes[${noteIndex}]`)
    )
    if (notes.length === 0) continue
    const first = notes[0]!
    const position = first.position ? obj(first.position, `${at}.position`) : undefined
    if (position && discussion.resolvable === true) {
      const newLine = typeof position.newLine === 'number' ? position.newLine : undefined
      const oldLine = typeof position.oldLine === 'number' ? position.oldLine : undefined
      const refs = position.diffRefs ? obj(position.diffRefs, `${at}.position.diffRefs`) : {}
      const filePath = str(position.newPath ?? position.oldPath, `${at}.position.path`, 1024)
      const comments = notes
        .filter((note) => note.system !== true)
        .map((note, noteIndex) => {
          const author = actorOf(note.author, `${at}.notes[${noteIndex}].author`)
          return {
            id: gidTail(note.id, `${at}.notes[${noteIndex}].id`),
            ...(author ? { author } : {}),
            body: bounded(note.body, `${at}.notes[${noteIndex}].body`, BODY_MAX),
            createdAt: requiredIsoTimestamp(note.createdAt, `${at}.notes[${noteIndex}].createdAt`),
          }
        })
      if (comments.length === 0) continue
      const line = newLine ?? oldLine
      items.push({
        kind: 'thread',
        id,
        path: filePath,
        ...(line !== undefined && line > 0 ? { line } : {}),
        side: newLine !== undefined ? 'right' : 'left',
        resolved: discussion.resolved === true,
        outdated:
          headSha !== undefined && typeof refs.headSha === 'string' && refs.headSha !== headSha,
        comments,
        createdAt: comments[0]!.createdAt,
      })
      continue
    }
    for (const [noteIndex, note] of notes.entries()) {
      const nat = `${at}.notes[${noteIndex}]`
      const author = actorOf(note.author, `${nat}.author`)
      const createdAt = requiredIsoTimestamp(note.createdAt, `${nat}.createdAt`)
      const noteId = gidTail(note.id, `${nat}.id`)
      const body = bounded(note.body, `${nat}.body`, BODY_MAX)
      if (note.system === true) {
        if (/^approved this merge request/i.test(body)) {
          items.push({
            kind: 'review',
            id: noteId,
            ...(author ? { author } : {}),
            state: 'approved',
            body: '',
            createdAt,
          })
          continue
        }
        const match = SYSTEM_EVENTS.find(([pattern]) => pattern.test(body))
        if (match) {
          const detail =
            match[1] === 'review_requested' ? /@([A-Za-z0-9_.-]+)/.exec(body)?.[1] : undefined
          items.push({
            kind: 'event',
            id: noteId,
            event: match[1],
            ...(author ? { actor: author } : {}),
            ...(detail ? { detail } : {}),
            createdAt,
          })
        }
        continue
      }
      items.push({ kind: 'comment', id: noteId, ...(author ? { author } : {}), body, createdAt })
    }
  }
  return items
}

export function mapJob(value: unknown, path: string): GitHubCheck {
  const item = obj(value, path)
  const status = str(item.status, `${path}.status`, 64).toUpperCase()
  const stage = item.stage
    ? optStr(obj(item.stage, `${path}.stage`).name, `${path}.stage.name`, 128)
    : undefined
  const name = str(item.name, `${path}.name`, 256)
  const conclusion: GitHubCheck['conclusion'] | undefined =
    status === 'SUCCESS'
      ? 'success'
      : status === 'FAILED'
        ? item.allowFailure === true
          ? 'neutral'
          : 'failure'
        : status === 'CANCELED'
          ? item.allowFailure === true
            ? 'neutral'
            : 'cancelled'
          : status === 'SKIPPED' || status === 'MANUAL'
            ? 'skipped'
            : undefined
  const startedAt = isoTimestamp(item.startedAt, `${path}.startedAt`)
  const completedAt = isoTimestamp(item.finishedAt, `${path}.finishedAt`)
  const failure = optStr(item.failureMessage, `${path}.failureMessage`, 4096)
  return {
    id: gidTail(item.id, `${path}.id`),
    name: `${stage ? `${stage} / ` : ''}${name}`.slice(0, 256),
    status:
      conclusion !== undefined
        ? 'completed'
        : status === 'RUNNING' || status === 'CANCELING'
          ? 'in_progress'
          : 'queued',
    ...(conclusion !== undefined ? { conclusion } : {}),
    ...(failure ? { title: cleanText(failure, 256).text.replace(/\n/g, ' ') } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(completedAt ? { completedAt } : {}),
  }
}

/** Count added and removed lines of a bare `@@` hunk patch. */
export function patchCounts(patch: string): { additions: number; deletions: number } {
  let additions = 0
  let deletions = 0
  for (const line of patch.split('\n')) {
    if (line.startsWith('+')) additions += 1
    else if (line.startsWith('-')) deletions += 1
  }
  return { additions, deletions }
}

/** Where a review comment on `line` of one side sits in a bare `@@` hunk patch, in GitLab's terms:
 *  a changed line has one number, an unchanged line needs both. Undefined when the patch does not
 *  hold the line. */
export function lineInPatch(
  patch: string,
  side: 'left' | 'right',
  line: number
): { old_line?: number; new_line?: number } | undefined {
  let oldLine = 0
  let newLine = 0
  for (const row of patch.replace(/\n$/, '').split('\n')) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row)
    if (hunk) {
      oldLine = Number(hunk[1])
      newLine = Number(hunk[2])
      continue
    }
    if (row.startsWith('\\') || oldLine + newLine === 0) continue
    const removed = row.startsWith('-')
    const added = row.startsWith('+')
    if (side === 'right' ? !removed && newLine === line : !added && oldLine === line)
      return {
        ...(added ? {} : { old_line: oldLine }),
        ...(removed ? {} : { new_line: newLine }),
      }
    if (!added) oldLine += 1
    if (!removed) newLine += 1
  }
  return undefined
}

export function mapDiff(value: unknown, path: string): GitHubChangedFile {
  const item = obj(value, path)
  const newPath = str(item.new_path, `${path}.new_path`, 1024)
  const oldPath = str(item.old_path, `${path}.old_path`, 1024)
  const raw = optStr(item.diff, `${path}.diff`, 16 * 1024 * 1024) ?? ''
  const patch = raw ? cleanText(raw, PATCH_MAX) : undefined
  const counts = patchCounts(raw)
  const status: GitHubChangedFile['status'] =
    item.new_file === true
      ? 'added'
      : item.deleted_file === true
        ? 'removed'
        : item.renamed_file === true
          ? 'renamed'
          : 'modified'
  return {
    path: newPath,
    ...(status === 'renamed' && oldPath !== newPath ? { previousPath: oldPath } : {}),
    status,
    additions: counts.additions,
    deletions: counts.deletions,
    ...(patch && patch.text ? { patch: patch.text } : {}),
    patchTruncated: patch?.truncated ?? (item.too_large === true || item.collapsed === true),
  }
}

export const projectId = (fullPath: string) => `projects/${encodeURIComponent(fullPath)}`

export const blocker = (code: DevError['code'], message: string): DevError => ({
  code,
  retryable: false,
  message,
})

export function idsOf(list: unknown, path: string): number[] {
  return arr(list ?? [], path).map((entry, index) =>
    num(obj(entry, `${path}[${index}]`).id, `${path}[${index}].id`)
  )
}

// ─── Registrar ──────────────────────────────────────────────────────────────

type GitLabRepoContext = Readonly<{
  repoId: string
  canonicalRoot: string
  /** The remote URL the repository was registered with, if it had one. */
  remote?: string
}>

export type GitLabRegistrarInput = {
  authority: ChannelAuthority
  scope: Scope
  resolveRepo(repoId: string): GitLabRepoContext | undefined
  listRepos(): readonly GitLabRepoContext[]
  /** Test seam: a scripted glab transport. */
  runGlab?: GlabRunner
  /** Workspace connections (ADR 0012): the active workspace's git hosting
   *  resolution. Absent keeps glab on the device's own credentials. */
  resolveGitHosting?: ConnectionsRuntime['resolveGitHosting']
  now?: () => number
  cacheTtlMs?: number
  /** Self-managed GitLab hosts trusted explicitly; gitlab.com is implied. */
  trustedHosts?: readonly string[]
}

export type Plan =
  | {
      kind: 'update'
      pullRequestId: string
      updatedAt: string
      patch: Record<string, unknown>
      expiresAt: number
      digest: string
    }
  | {
      kind: 'merge'
      pullRequestId: string
      headSha: string
      method: GitHubMergeMethod
      deleteBranch: boolean
      blockers: readonly DevError[]
      expiresAt: number
      digest: string
    }
  | {
      kind: 'auto-merge'
      pullRequestId: string
      headSha: string
      enabled: boolean
      method: GitHubMergeMethod
      blockers: readonly DevError[]
      expiresAt: number
      digest: string
    }
  | {
      kind: 'rebase'
      pullRequestId: string
      headSha: string
      blockers: readonly DevError[]
      expiresAt: number
      digest: string
    }

export type Parts = { fullPath: string; iid: number }
