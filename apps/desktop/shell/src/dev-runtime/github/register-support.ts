// Production GitHub remote source-control registrar for the #423 slice.
//
// Layered on the #399 local-git lane: push, pull-request creation/management,
// CI checks, and update-branch. Every operation is scope-bound through the M10
// channel gate, and every `repository`/`pull_request` resource binding is
// re-proven against the worktree service's records before anything runs —
// pushes execute only from canonical worktree roots whose live record still
// binds the same repository at the planned generation.
//
// Credentials are never stored, passed, or logged by this slice: GitHub auth
// comes from the user's existing `gh` CLI context (its per-host credential
// configuration), reached through a fixed-argv, bounded runner with a minimal
// environment. Token values can therefore enter neither argv, env, logs, nor
// errors — every error surface is credential-redacted, and `gh` JSON is
// treated as untrusted input decoded through strict shape guards.
//
// Reads cache by repository/PR with a short TTL, refresh visible rows on
// demand, and degrade to the last known read model (marked stale) only on
// rate limits and network loss. All mutations (push, PR create/update/merge,
// update branch) re-read server truth before reporting success, and the
// destructive ones are plan/commit pairs like the local lane's discard/
// restore: a reviewed plan binds exact facts (SHAs, generations, digests),
// and the paired commit re-proves every fact at execution time. There is no
// raw `--force` in this universe: the only force path is the explicit
// `--force-with-lease=<ref>:<expectedSha>` flow, which refuses protected and
// default branches outright.

import type {
  DevError,
  GitHubCheck,
  GitHubMilestone,
  GitHubPullRequest,
  Scope,
} from '../../../../../../packages/types/src/dev-runtime'
import type { ChannelAuthority } from '../channel/authority'
import type { ConnectionsRuntime } from '../connections/register'
import { GIT_CHILD_TIMEOUT_MS, gitChildEnv, resolveCliExecutable } from '../worktrees/git-run'
import type { FileIdentityValue } from '../worktrees/identity'
import { UntrustedError, arr, isoTimestamp, literal, num, obj, optStr, str } from './untrusted'
import { withTelemetryOptOut } from '../../telemetry-opt-out'
import { devError } from '../dev-error'

export const PLAN_TTL_MS = 10 * 60_000
export const CACHE_TTL_MS = 30_000
export const PAGE_MAX = 100
/** The `dev.github.repositories` ceiling. */
export const REPO_LIST_MAX = 200
/** Organizations read for the repository listing. */
export const ORGANIZATION_LIST_MAX = 100
/** Repositories from open-membership organizations kept at the end of the listing: enough for
 *  the client to offer them to members, never enough to crowd the account's own. */
export const OPEN_MEMBERSHIP_ALLOWANCE = 20

/** GitHub organizations anyone can join by signing up for something, not a team: every Unreal
 *  Engine licensee who links GitHub joins EpicGames. Kept in step with dev-view's
 *  source-control-app/model/open-membership.ts, which hides them in the sidebar. */
const OPEN_MEMBERSHIP_ORGANIZATIONS: ReadonlySet<string> = new Set(['epicgames'])

/** A GitHub organization login, safe to place in a REST path. */
export const ORGANIZATION_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/

export function isOpenMembershipOrganization(login: string): boolean {
  return OPEN_MEMBERSHIP_ORGANIZATIONS.has(login.toLowerCase())
}
const GH_READ_BUDGET = 2 * 1024 * 1024
export const TITLE_MAX = 256
export const BODY_MAX = 65_536
export const DEFAULT_HOST = 'github.com'
export const GH_EXIT_AUTH = 4
export const NUL = '\u0000'

/** Remote URLs and any embedded user-info are redacted before an error
 *  message, log, or DTO ever sees them (shared convention with the git lane). */
export function redactCredentials(text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)([^\s/@]+)@/gi, '$1<redacted>@')
}

export function iso(at: number): string {
  return new Date(at).toISOString()
}

// ─── gh transport ───────────────────────────────────────────────────────────

export type GhRunResult = Readonly<{
  stdout: string
  stderr: string
  exitCode: number
  /** Spawn-level failure (gh binary absent) — typed before any command runs. */
  spawnCode?: 'capability_unavailable'
}>

export type GhRunner = (
  args: readonly string[],
  options?: {
    timeoutMs?: number
    maxOutputBytes?: number
    /** A JSON request body for `gh api --input -`; never credential material. */
    stdin?: string
    /** Workspace-connection token env for this one child (ADR 0012). */
    env?: Readonly<Record<string, string>>
  }
) => Promise<GhRunResult>

/** Default bounded, argv-only gh runner. The environment is the worktree
 *  service's minimal git child env plus `GH_PROMPT_DISABLED`: gh resolves its
 *  credentials from its own host-scoped configuration under HOME, so token
 *  values never pass through this process's argv or env. stdin is ignored
 *  unless the caller supplies a request body, so an interactive gh prompt
 *  fails typed instead of hanging the pipeline. The executable goes through
 *  the shared CLI resolver: launchd's PATH hides Homebrew installs from a
 *  Dock-launched app. */
export const defaultRunGh: GhRunner = async (args, options) => {
  let proc: Bun.Subprocess<'ignore' | Uint8Array, 'pipe', 'pipe'>
  try {
    proc = Bun.spawn([resolveCliExecutable('gh') ?? 'gh', ...args], {
      env: withTelemetryOptOut({ ...gitChildEnv(), GH_PROMPT_DISABLED: '1', ...options?.env }),
      stdin: options?.stdin !== undefined ? new TextEncoder().encode(options.stdin) : 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      stdout: '',
      stderr: /ENOENT|not found/i.test(message)
        ? 'the gh CLI is not installed on this machine'
        : message,
      exitCode: 127,
      spawnCode: 'capability_unavailable',
    }
  }
  const timeoutMs = options?.timeoutMs ?? GIT_CHILD_TIMEOUT_MS
  const timer = setTimeout(() => {
    try {
      proc.kill()
    } catch {
      // Already exited.
    }
  }, timeoutMs)
  timer.unref?.()
  const read = async (stream: ReadableStream<Uint8Array>, what: string): Promise<string> => {
    const decoder = new TextDecoder('utf-8', { fatal: false })
    let total = 0
    let text = ''
    for await (const chunk of stream) {
      total += chunk.byteLength
      if (total > (options?.maxOutputBytes ?? GH_READ_BUDGET)) {
        try {
          proc.kill()
        } catch {
          // Already exiting.
        }
        throw devError('limit_exceeded', `gh ${String(args[0])} ${what} exceeded its output budget`)
      }
      text += decoder.decode(chunk, { stream: true })
    }
    return text + decoder.decode()
  }
  const [stdout, stderr, exitCode] = await Promise.all([
    read(proc.stdout, 'stdout'),
    read(proc.stderr, 'stderr'),
    proc.exited,
  ])
  clearTimeout(timer)
  return { stdout, stderr, exitCode }
}

// ─── Remote URL parsing ─────────────────────────────────────────────────────

export type ParsedRemote = Readonly<{
  host: string
  owner: string
  repo: string
}>

/** Parse a git remote URL into a GitHub host/owner/repo triple. Accepts
 *  https, ssh, and scp-like syntaxes; rejects anything with whitespace,
 *  control characters, dot segments, or absurd lengths. Hosts outside the
 *  explicit trust list are refused, so github.com credentials (handled by gh
 *  per host) are never sent elsewhere. */
export function parseGitHubRemote(rawUrl: string, trustedHosts: readonly string[]): ParsedRemote {
  const url = rawUrl.trim()
  if (url.length === 0 || url.length > 2048)
    throw devError('invalid_state', 'remote URL is malformed')
  // oxlint-disable-next-line no-control-regex -- remote validation intentionally rejects control characters
  if (/[\s\u0000-\u001f]/.test(url))
    throw devError('invalid_state', 'remote URL contains whitespace or control characters')
  let host: string | undefined
  let path: string | undefined
  const https = url.match(/^https?:\/\/(?:[^/@]+@)?([^/?#]+)\/([^?#]*?)(?:\.git)?\/?$/i)
  const ssh = url.match(/^ssh:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+(?=\/))?[/:]\/?(.+?)(?:\.git)?\/?$/i)
  const scp = url.match(/^(?:[^@/]+@)?([^:/]+):(?!\/\/)(.+?)(?:\.git)?\/?$/)
  if (https) {
    host = (https[1] ?? '').toLowerCase()
    path = https[2]
  } else if (ssh) {
    host = (ssh[1] ?? '').toLowerCase()
    path = ssh[2]
  } else if (scp) {
    host = (scp[1] ?? '').toLowerCase()
    path = scp[2]
  }
  if (!host || !path)
    throw devError('unsupported_capability', 'remote is not a recognized GitHub URL')
  // GitHub's SSH address on port 443, for networks that block port 22.
  if (!https && host === 'ssh.github.com') host = 'github.com'
  // Host trust comes before the path shape: a GitLab remote with nested groups
  // (gitlab.com/group/subgroup/repo) is a remote on another host, not a
  // malformed GitHub path, and callers hide GitHub features for it.
  if (!trustedHosts.includes(host))
    throw devError(
      'remote_host_untrusted',
      `host ${host} is not trusted for GitHub operations; trust it explicitly before use`
    )
  const segments = path.split('/').filter((segment) => segment.length > 0)
  if (segments.length !== 2 || segments.some((segment) => segment === '.' || segment === '..'))
    throw devError('invalid_state', 'remote path is not an owner/repository pair')
  const [owner, repo] = segments as [string, string]
  if (!/^[A-Za-z0-9-]{1,100}$/.test(owner) || !/^[A-Za-z0-9._-]{1,100}$/.test(repo))
    throw devError('invalid_state', 'remote owner/repository is malformed')
  return { host, owner, repo }
}

// ─── Registrar ──────────────────────────────────────────────────────────────

export type GithubRepoContext = Readonly<{
  repoId: string
  canonicalRoot: string
  remote?: string
  defaultBranch?: string
}>

type GithubWorktreeContext = Readonly<{
  canonicalRoot: string
  rootIdentity: FileIdentityValue
  generation: number
  lifecycle: string
  repoId: string
}>

export type GithubRegistrarInput = {
  authority: ChannelAuthority
  scope: Scope
  /** Owner-only runtime data directory for crash-safe PR-create reconciliation. */
  dataDir: string
  /** Fail-closed resolution of the registered repository record. */
  resolveRepo(repoId: string): GithubRepoContext | undefined
  /** Registered repository records, for binding a remote PR to a local repo. */
  listRepos(): readonly GithubRepoContext[]
  /** Fail-closed resolution of the live worktree record (with its repoId). */
  resolveWorktree(worktreeId: string): GithubWorktreeContext | undefined
  /** Test seam: inject a scripted gh transport (no network in tests). */
  runGh?: GhRunner
  /** Workspace connections (ADR 0012): the active workspace's git hosting
   *  resolution. Absent keeps gh/git on the device's own credentials. */
  resolveGitHosting?: ConnectionsRuntime['resolveGitHosting']
  now?: () => number
  cacheTtlMs?: number
  /** Hosts trusted for GitHub operations; github.com is always implied. */
  trustedHosts?: readonly string[]
  /** Extra refs the force-with-lease flow must always refuse. */
  protectedRefs?: readonly string[]
}

export type PlanEntry =
  | {
      kind: 'push'
      kindOfPush: 'normal' | 'force'
      repoId: string
      worktreeId: string
      generation: number
      ref: string
      localSha: string
      remoteSha?: string
      host: string
      owner: string
      repo: string
      expiresAt: number
      digest: string
    }
  | {
      kind: 'pr-update'
      pullRequestId: string
      expectedUpdatedAt: string
      patch: Record<string, unknown>
      expiresAt: number
      digest: string
    }
  | {
      kind: 'pr-merge'
      pullRequestId: string
      headSha: string
      method: 'merge' | 'squash' | 'rebase'
      deleteBranch: boolean
      blockers: readonly DevError[]
      expiresAt: number
      digest: string
    }
  | {
      kind: 'update-branch'
      pullRequestId: string
      worktreeId: string
      generation: number
      strategy: 'merge'
      headSha: string
      baseSha: string
      expiresAt: number
      digest: string
    }

export type CacheEntry = Readonly<{ value: unknown; observedAt: number }>
export type PrCreateRecord = Readonly<{ startedAt: string }>

export const PR_ID_PATTERN = /^gh:([A-Za-z0-9-]{1,100})\/([A-Za-z0-9._-]{1,100})#(\d{1,9})$/
export const SHA_PATTERN = /^[0-9a-f]{40}$/

export function pullRequestIdOf(owner: string, repo: string, number: number): string {
  return `gh:${owner}/${repo}#${number}`
}

/** GitHub's other words for a check run that has not started: a deployment protection rule holds
 *  it (`waiting`), a concurrency limit holds it (`pending`), or it was only just asked for. */
const NOT_STARTED: ReadonlySet<unknown> = new Set(['waiting', 'requested', 'pending'])

export function mapCheck(payload: unknown): GitHubCheck {
  const item = obj(payload, 'check')
  const status = NOT_STARTED.has(item.status)
    ? 'queued'
    : literal(item.status, ['queued', 'in_progress', 'completed'] as const, 'check.status')
  const conclusion =
    item.conclusion === undefined || item.conclusion === null
      ? undefined
      : // A workflow that could not start at all failed.
        literal(
          item.conclusion === 'startup_failure' ? 'failure' : item.conclusion,
          [
            'success',
            'failure',
            'neutral',
            'cancelled',
            'skipped',
            'timed_out',
            'action_required',
            'stale',
          ] as const,
          'check.conclusion'
        )
  const detailsUrl = checkUrl(item.details_url, 'check.details_url')
  const output =
    item.output === undefined || item.output === null ? undefined : obj(item.output, 'check.output')
  const title = output ? optStr(output.title, 'check.output.title', 4096) : undefined
  const startedAt = isoTimestamp(item.started_at, 'check.started_at')
  const completedAt = isoTimestamp(item.completed_at, 'check.completed_at')
  return {
    id: String(num(item.id, 'check.id')),
    name: str(item.name, 'check.name', 256),
    status,
    ...(conclusion !== undefined ? { conclusion } : {}),
    // oxlint-disable-next-line no-control-regex -- stripping provider control characters is intentional
    ...(title ? { title: title.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 256) } : {}),
    ...(detailsUrl !== undefined ? { detailsUrl } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(completedAt !== undefined ? { completedAt } : {}),
  }
}

/** A check's link, left out when it is empty or longer than the DTO carries: an app may put a
 *  signed URL there, and one long link must not fail the whole list. */
function checkUrl(value: unknown, path: string): string | undefined {
  const url = optStr(value, path, 65_536)
  return url !== undefined && url.length > 0 && url.length <= 512 ? url : undefined
}

/** A commit status (the older API CircleCI, Jenkins and Vercel report through) as a check. Its
 *  numeric id is another id space than check runs', so it carries a prefix. */
export function mapCommitStatus(payload: unknown): GitHubCheck {
  const item = obj(payload, 'status')
  const state = literal(
    item.state,
    ['success', 'pending', 'failure', 'error'] as const,
    'status.state'
  )
  const title = optStr(item.description, 'status.description', 4096)
  const detailsUrl = checkUrl(item.target_url, 'status.target_url')
  const startedAt = isoTimestamp(item.created_at, 'status.created_at')
  const completedAt = isoTimestamp(item.updated_at, 'status.updated_at')
  return {
    id: `status-${num(item.id, 'status.id')}`,
    name: str(item.context, 'status.context', 4096).slice(0, 256),
    ...(state === 'pending'
      ? { status: 'in_progress' as const }
      : {
          status: 'completed' as const,
          conclusion: state === 'success' ? ('success' as const) : ('failure' as const),
        }),
    // oxlint-disable-next-line no-control-regex -- stripping provider control characters is intentional
    ...(title ? { title: title.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 256) } : {}),
    ...(detailsUrl !== undefined ? { detailsUrl } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(completedAt !== undefined && state !== 'pending' ? { completedAt } : {}),
  }
}

export function mapMilestone(payload: unknown, owner: string, repo: string): GitHubMilestone {
  const item = obj(payload, 'milestone')
  const number = num(item.number, 'milestone.number')
  const dueOn = isoTimestamp(item.due_on, 'milestone.due_on')
  return {
    id: `ghm:${owner}/${repo}#${number}`,
    number,
    title: str(item.title ?? '', 'milestone.title', 512),
    state: literal(item.state, ['open', 'closed'] as const, 'milestone.state'),
    ...(dueOn !== undefined ? { dueOn } : {}),
    openIssues: num(item.open_issues, 'milestone.open_issues'),
    closedIssues: num(item.closed_issues, 'milestone.closed_issues'),
    url: str(item.html_url, 'milestone.html_url', 512),
  }
}

/** Endpoints either return a bare array or `{ total_count, <key>: [...] }`. */
export function decodeJsonList(payload: unknown, key: string): readonly unknown[] {
  if (Array.isArray(payload)) return payload
  return arr(obj(payload, key)[key], key)
}

export function reviewDecisionOf(reviews: readonly unknown[]): GitHubPullRequest['reviewDecision'] {
  const latest = new Map<string, string>()
  for (const review of reviews) {
    const item = obj(review, 'review')
    const user =
      item.user === undefined || item.user === null ? undefined : obj(item.user, 'review.user')
    const login = user !== undefined ? str(user.login, 'review.user.login', 100) : ''
    const state = str(item.state, 'review.state', 32)
    if (login.length > 0) latest.set(login, state)
  }
  const states = [...latest.values()]
  if (states.includes('CHANGES_REQUESTED')) return 'changes_requested'
  if (states.includes('APPROVED')) return 'approved'
  if (states.length > 0) return 'review_required'
  return undefined
}

export function mapGithubError(error: unknown): unknown {
  const candidate = error as { code?: unknown; message?: unknown; retryable?: unknown }
  if (
    candidate &&
    typeof candidate.code === 'string' &&
    typeof candidate.message === 'string' &&
    (candidate.retryable === undefined || typeof candidate.retryable === 'boolean')
  ) {
    if (candidate.retryable === undefined)
      return devError(candidate.code as DevError['code'], redactCredentials(candidate.message))
    return { ...candidate, message: redactCredentials(candidate.message) }
  }
  if (error instanceof UntrustedError)
    return devError(
      'corrupt_state',
      `provider output did not decode: ${redactCredentials(error.message)}`
    )
  return error instanceof Error
    ? devError('invalid_state', redactCredentials(error.message))
    : devError('invalid_state', 'github operation failed')
}
