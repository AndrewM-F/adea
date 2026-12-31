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
import { CappedMap, ExpiringMap, PROVIDER_CACHE_MAX } from '../bounded-map'
import { randomUUID } from 'node:crypto'
import { chmodSync, closeSync, mkdirSync, openSync, readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

import type {
  DevCommand,
  DevError,
  DevOperation,
  DevRuntimePage,
  GitHubAccount,
  GitHubAheadBehind,
  GitHubCheck,
  GitHubIssue,
  GitHubPullRequest,
  GitHubRepository,
  GitHubRepositorySummary,
  GitPushResult,
  GitUpdateBranchResult,
  MutationPlan,
} from '../../../../../../packages/types/src/dev-runtime'
import { devOperationDecoders } from '../../../../../../packages/types/src/dev-runtime'
import {
  createGitRemoteEnvResolver,
  ghTokenEnv,
  hostnameArg,
  httpCredentialRefusal,
} from '../connections/transport-env'
import { isBranchName } from '../git/branch-name'
import { createDurableJsonStore } from '../host-store'
import { GIT_CHILD_TIMEOUT_MS, GIT_HOOKED_TIMEOUT_MS, runGit } from '../worktrees/git-run'
import {
  applyDraftState,
  createCollaborationHandlers,
  forgetCollaborationReads,
  readDefaultBranchHead,
  type CollaborationReads,
} from './collaboration'
import { VIEWER_REPOSITORIES_QUERY, graphqlData } from './graphql'
import {
  arr,
  avatarUrl,
  bool,
  gitSha,
  literal,
  num,
  obj,
  optStr,
  requiredIsoTimestamp,
  str,
  untrusted,
} from './untrusted'
import {
  BODY_MAX,
  CACHE_TTL_MS,
  DEFAULT_HOST,
  GH_EXIT_AUTH,
  NUL,
  PAGE_MAX,
  PLAN_TTL_MS,
  PR_ID_PATTERN,
  OPEN_MEMBERSHIP_ALLOWANCE,
  ORGANIZATION_LIST_MAX,
  ORGANIZATION_LOGIN,
  REPO_LIST_MAX,
  SHA_PATTERN,
  TITLE_MAX,
  decodeJsonList,
  defaultRunGh,
  isOpenMembershipOrganization,
  iso,
  mapCheck,
  mapCommitStatus,
  mapGithubError,
  mapMilestone,
  parseGitHubRemote,
  pullRequestIdOf,
  redactCredentials,
  reviewDecisionOf,
} from './register-support'
import type {
  CacheEntry,
  GhRunResult,
  GhRunner,
  GithubRegistrarInput,
  GithubRepoContext,
  ParsedRemote,
  PlanEntry,
  PrCreateRecord,
} from './register-support'
export { redactCredentials, parseGitHubRemote } from './register-support'

/** Check-run pages read for one commit: 1,000 runs, GitHub's own ceiling per check suite. */
const CHECK_PAGES_MAX = 10

/** git's own words for a push the remote refused because its branch moved. */
const REMOTE_MOVED = /\(non-fast-forward\)|\(fetch first\)|\(stale info\)|non-fast-forward/i

/**
 * git's and the HTTP transport's words for a push refused for lack of credentials. Matched as
 * phrases, never as a bare "auth" or "403": a path in the message (a runner's temp directory such
 * as `.tmp/17980403630/`, an `/oauth/` URL) must not read as an auth failure.
 */
const AUTH_REFUSED =
  /authentication failed|could not read (?:username|password)|terminal prompts disabled|permission denied \(publickey|invalid username or password|\bhttp(?:\/[\d.]+)? 40[13]\b|returned error: 40[13]\b|\b40[13] (?:forbidden|unauthorized)\b|permission to [^\s]+ denied/i

/** The typed error for a failed `git push`, from its stderr. */
export function classifyPushFailure(stderr: string): DevError {
  const message = redactCredentials(stderr.trim().slice(0, 512) || 'push failed')
  const text = message.toLowerCase()
  if (text.includes('protected branch') || text.includes('branch is protected'))
    return devError('branch_protected', message)
  // A branch that moved is the remote's own answer to this push: it wins over anything else.
  if (REMOTE_MOVED.test(message)) return devError('remote_changed', message)
  if (AUTH_REFUSED.test(message)) return devError('auth_required', message)
  if (text.includes('rejected')) return devError('remote_changed', message)
  return devError('remote_unavailable', message, true)
}
export type {
  GhRunResult,
  GhRunner,
  ParsedRemote,
  GithubRepoContext,
  GithubRegistrarInput,
} from './register-support'
import { devError, refuseBlocked } from '../dev-error'
import { sha256Text } from '../sha256-text'

export function registerGithubRuntime(input: GithubRegistrarInput): {
  commands: readonly DevOperation[]
  registeredCommands: number
} {
  const now = input.now ?? Date.now
  const baseRunGh = input.runGh ?? defaultRunGh
  // Every gh child resolves its host's workspace connection: a binding adds
  // that host's token to this child's env only; no binding is the device's
  // own `gh auth` (reported `device_default` in the connections audit).
  const runGh: GhRunner = async (args, options) => {
    const resolution = input.resolveGitHosting?.({
      host: hostnameArg(args) ?? DEFAULT_HOST,
      operation: 'github.api',
    })
    const env = resolution ? ghTokenEnv(resolution) : undefined
    return baseRunGh(args, env ? { ...options, env } : options)
  }
  const originEnv = input.resolveGitHosting
    ? createGitRemoteEnvResolver(input.resolveGitHosting)
    : undefined
  const cacheTtlMs = input.cacheTtlMs ?? CACHE_TTL_MS
  const trustedHosts = [...new Set([...(input.trustedHosts ?? []), DEFAULT_HOST])]
  const protectedRefs = input.protectedRefs ?? []
  const plans = new ExpiringMap<PlanEntry>(now)
  const cache = new CappedMap<CacheEntry>(PROVIDER_CACHE_MAX)
  const prCreateDir = join(input.dataDir, 'dev-runtime', 'github', 'pr-create')
  const prCreateLocksDir = join(prCreateDir, 'locks')
  const creatingPullRequests = new Set<string>()
  /** Local optimistic-concurrency tokens for PR read models: the version
   *  bumps only when the server-side updatedAt moved. */
  const prVersions = new Map<string, { updatedAt: string; version: number }>()

  function requireScope(command: DevCommand): void {
    if (
      command.scope.accountId !== input.scope.accountId ||
      command.scope.workspaceId !== input.scope.workspaceId ||
      command.scope.runtimeNodeId !== input.scope.runtimeNodeId
    )
      throw devError('unauthorized', 'github scope is not authorized on this runtime node')
  }

  function resourceOf(command: DevCommand, kind: string, bodyId: unknown): string {
    const resource = command.resource
    if (resource === undefined)
      throw devError('identity_mismatch', `this operation requires a ${kind} resource`)
    if (resource.kind !== kind) throw devError('identity_mismatch', `resource kind must be ${kind}`)
    if (typeof bodyId === 'string' && bodyId.length > 0 && resource.id !== bodyId)
      throw devError('identity_mismatch', 'resource id does not match the request body')
    return resource.id
  }

  /** Classify a gh failure as a typed DevError; the message is credential-
   *  redacted and bounded, and never echoes raw transport text unredacted. */
  function classifyGh(result: GhRunResult, operation: string): DevError {
    const stderr = redactCredentials(result.stderr.trim().slice(0, 512))
    // Matched without the URLs a message quotes: a repository named "form-validation" is not a
    // validation failure.
    const words = stderr.replace(/https?:\/\/\S+/gi, '')
    if (result.spawnCode === 'capability_unavailable')
      return devError(
        'capability_unavailable',
        'the gh CLI is not available; install and authenticate it to use GitHub operations',
        true
      )
    // The bounded runner ends a gh that never answers with a signal, so it exits without a word.
    if (result.exitCode === 143 || result.exitCode === 137)
      return devError('timeout', `${operation} took too long; GitHub did not answer`, true)
    if (
      result.exitCode === GH_EXIT_AUTH ||
      /gh auth|authentication required|HTTP 401|bad credentials/i.test(words)
    )
      return devError('unauthenticated', `gh is not authenticated for this operation: ${stderr}`)
    if (/rate limit/i.test(words))
      return devError('rate_limited', `GitHub rate limit was hit: ${stderr}`, true)
    // GraphQL's not found is "Could not resolve to a Repository"; a DNS failure names a host.
    if (/HTTP 404|not found|could not resolve to an? /i.test(words))
      return devError('not_found', `${operation} target was not found on the remote: ${stderr}`)
    if (/HTTP 403|resource not accessible/i.test(words))
      return devError('unauthorized', `GitHub refused the operation: ${stderr}`)
    if (/HTTP 422|already_exists|validation/i.test(words))
      return devError('invalid_state', `GitHub rejected the request: ${stderr}`)
    if (
      /HTTP 5\d\d|error connecting to|could not resolve|dial tcp|connection refused|context deadline|network/i.test(
        words
      )
    )
      return devError('remote_unavailable', `GitHub was unreachable: ${stderr}`, true)
    return devError(
      'invalid_state',
      `${operation} failed: ${stderr || `gh exited ${result.exitCode}`}`
    )
  }

  /** True when a failed PR-create POST provably had zero side effects: the
   *  request never reached GitHub's evaluator (spawn failure or pre-flight
   *  auth gate), was throttled before evaluation (rate limit), or GitHub
   *  evaluated it and refused it with a definitive HTTP 4xx response. Only
   *  these outcomes may release the durable create intent for retry
   *  (#597). Ambiguous deliveries — timeouts, HTTP 5xx, lost networks,
   *  unreadable output — keep the fence: GitHub may have created the pull
   *  request even though no response was observed. */
  function deterministicPrCreateRefusal(result: GhRunResult): boolean {
    if (result.spawnCode === 'capability_unavailable') return true
    const status = Number(result.stderr.match(/HTTP (\d{3})/)?.[1])
    if (Number.isSafeInteger(status)) return status >= 400 && status <= 499
    // No HTTP verdict on stderr: only pre-flight local refusals are
    // definitive; anything else (generic failures, killed processes) stays
    // ambiguous and keeps the durable intent.
    const code = classifyGh(result, 'pull request create').code
    return (
      code === 'capability_unavailable' || code === 'unauthenticated' || code === 'rate_limited'
    )
  }

  type GhJsonOptions = Readonly<{
    cacheKey?: string
    /** Serve a fresh cached payload instead of running gh (read models). */
    allowCached?: boolean
    /** Serve the last cached payload when the read fails with a staleable
     *  error (rate limit / network loss) — staleness is reported in the DTO. */
    staleFallback?: boolean
  }>

  async function ghJson(args: readonly string[], options: GhJsonOptions = {}): Promise<unknown> {
    const { cacheKey, allowCached = false, staleFallback = true } = options
    if (allowCached && cacheKey !== undefined) {
      const entry = cache.get(cacheKey)
      if (entry && now() - entry.observedAt < cacheTtlMs) return entry.value
    }
    let result: GhRunResult
    try {
      result = await runGh(args)
    } catch (error) {
      const stale = staleFallback && cacheKey !== undefined ? cache.get(cacheKey)?.value : undefined
      if (stale !== undefined) return stale
      throw error
    }
    if (result.exitCode !== 0) {
      const failure = classifyGh(result, 'github read')
      const stale = staleFallback && cacheKey !== undefined ? cache.get(cacheKey)?.value : undefined
      if (stale !== undefined && STALEABLE_CODES.has(failure.code)) return stale
      throw failure
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(result.stdout)
    } catch {
      throw devError('corrupt_state', 'gh returned output that is not valid JSON')
    }
    if (cacheKey !== undefined) cache.set(cacheKey, { value: parsed, observedAt: now() })
    return parsed
  }

  /** One page of a GraphQL connection: the viewer's own repositories, their organizations, or
   *  one organization's repositories. A partial reply (for example an organization that enforces
   *  SAML SSO answers with an `errors` entry next to what it could read) still lists what was
   *  readable; a reply with no connection at all fails closed. */
  async function readConnectionPage(
    query: string,
    variables: Readonly<Record<string, unknown>>,
    path: readonly [string, string]
  ): Promise<{ nodes: readonly unknown[]; endCursor?: string }> {
    const cacheKey = `connection:${path.join('.')}:${JSON.stringify(variables)}`
    type Page = { nodes: readonly unknown[]; endCursor?: string }
    let result: GhRunResult
    try {
      result = await runGh(apiArgs(DEFAULT_HOST, 'graphql', ['--input', '-', '--method', 'POST']), {
        stdin: JSON.stringify({ query, variables }),
      })
    } catch (error) {
      const stale = cache.get(cacheKey)?.value
      if (stale !== undefined) return stale as Page
      throw error
    }
    if (result.exitCode !== 0) {
      const failure = classifyGh(result, 'github read')
      const stale = cache.get(cacheKey)?.value
      if (stale !== undefined && STALEABLE_CODES.has(failure.code)) return stale as Page
      throw failure
    }
    let payload: unknown
    try {
      payload = JSON.parse(result.stdout)
    } catch {
      throw devError('corrupt_state', 'gh returned output that is not valid JSON')
    }
    const root = obj(payload, 'graphql')
    const data =
      root.data === null || root.data === undefined
        ? graphqlData(payload)
        : obj(root.data, 'graphql.data')
    const [owner, field] = path
    const label = `${owner}.${field}`
    const connection = obj(obj(data[owner], owner)[field], label)
    const pageInfo = obj(connection.pageInfo, `${label}.pageInfo`)
    const end = optStr(pageInfo.endCursor, `${label}.endCursor`, 512)
    const page: Page = {
      nodes: arr(connection.nodes, `${label}.nodes`).filter((node) => node !== null),
      ...(pageInfo.hasNextPage === true && end !== undefined ? { endCursor: end } : {}),
    }
    cache.set(cacheKey, { value: page, observedAt: now() })
    return page
  }

  /** Up to `limit` nodes of one connection, following its cursor. */
  async function readConnection(
    query: string,
    variables: Readonly<Record<string, unknown>>,
    path: readonly [string, string],
    limit: number
  ): Promise<unknown[]> {
    const entries: unknown[] = []
    let after: string | null = null
    while (entries.length < limit) {
      const page = await readConnectionPage(
        query,
        { ...variables, first: Math.min(PAGE_MAX, limit - entries.length), after },
        path
      )
      entries.push(...page.nodes)
      if (page.endCursor === undefined) break
      after = page.endCursor
    }
    return entries.slice(0, limit)
  }

  const STALEABLE_CODES: ReadonlySet<DevError['code']> = new Set([
    'rate_limited',
    'remote_unavailable',
    'unavailable',
    'timeout',
  ])

  /** gh api argument builder: explicit --hostname keeps credentials scoped to
   *  their host; never a token, never shell text. */
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept local with the provider's transport seam
  function apiArgs(host: string, path: string, extra: readonly string[] = []): string[] {
    return ['api', path, '--hostname', host, ...extra]
  }

  // ── Repository context ────────────────────────────────────────────────────

  async function remoteOf(canonicalRoot: string, remoteName: string): Promise<ParsedRemote> {
    // The configured URL (not `remote get-url`, which applies insteadOf
    // rewrites) is what names the host; git transport still honors any local
    // rewrite, while host trust and owner/repo parsing see the real origin.
    const result = await runGit(['config', '--get', `remote.${remoteName}.url`], {
      cwd: canonicalRoot,
    }).catch(() => ({ stdout: '', stderr: 'no such remote', exitCode: 128 }))
    if (result.exitCode === 0) return parseGitHubRemote(result.stdout.trim(), trustedHosts)
    // A checkout without `origin` (its remotes named `github` or `upstream`): the first
    // configured remote on a trusted GitHub host, in config order.
    if (remoteName === 'origin') {
      const listed = await runGit(['config', '--get-regexp', '^remote\\..*\\.url$'], {
        cwd: canonicalRoot,
      }).catch(() => undefined)
      for (const line of listed?.exitCode === 0 ? listed.stdout.split('\n') : []) {
        const space = line.indexOf(' ')
        if (space <= 0) continue
        try {
          return parseGitHubRemote(line.slice(space + 1).trim(), trustedHosts)
        } catch {
          continue
        }
      }
    }
    throw devError('invalid_state', `the repository has no ${remoteName} remote configured`)
  }

  function repoContext(command: DevCommand): { repoId: string; record: GithubRepoContext } {
    requireScope(command)
    const body = command.body as { repoId?: unknown }
    const repoId = resourceOf(command, 'repository', body.repoId)
    const record = input.resolveRepo(repoId)
    if (record === undefined)
      throw devError('not_found', 'repository is not registered on this runtime node')
    return { repoId, record }
  }

  function prIdParts(pullRequestId: string): {
    owner: string
    repo: string
    number: number
  } {
    const match = pullRequestId.match(PR_ID_PATTERN)
    if (!match) throw devError('identity_mismatch', 'pull request id is malformed')
    return { owner: match[1] as string, repo: match[2] as string, number: Number(match[3]) }
  }

  /** Bind a remote PR back to the local repository registry when one of the
   *  registered repositories carries a remote that parses to the same
   *  host/owner/repo; otherwise a stable remote-derived id keeps the DTO
   *  decodable and honest about being unbound to a local registration.
   *  Parsed remote URLs are pure for a given trust list, so repeating them
   *  across registered-repository scans need not re-run the URL parser. */
  const parsedRemoteCache = new CappedMap<ParsedRemote | null>(PROVIDER_CACHE_MAX * 8)
  function parsedRegisteredRemote(rawUrl: string): ParsedRemote | undefined {
    const cached = parsedRemoteCache.get(rawUrl)
    if (cached !== undefined) return cached ?? undefined
    try {
      const parsed = parseGitHubRemote(rawUrl, trustedHosts)
      parsedRemoteCache.set(rawUrl, parsed)
      return parsed
    } catch {
      parsedRemoteCache.set(rawUrl, null)
      return undefined
    }
  }

  function repoIdForRemote(parts: { owner: string; repo: string }): string {
    for (const record of input.listRepos()) {
      const rawUrl = record.remote
      if (rawUrl === undefined) continue
      const parsed = parsedRegisteredRemote(rawUrl)
      if (parsed?.owner === parts.owner && parsed.repo === parts.repo) return record.repoId
    }
    return `remote:${parts.owner}/${parts.repo}`
  }

  // ── gh DTO mapping (untrusted → typed) ───────────────────────────────────

  function mapAccount(payload: unknown, host: string): GitHubAccount {
    const item = obj(payload, 'account')
    const login = str(item.login, 'account.login', 100)
    const name = optStr(item.name, 'account.name', 256)
    const profileUrl = optStr(item.html_url, 'account.html_url', 512)
    const avatar = avatarUrl(item.avatar_url)
    return {
      provider: 'github',
      host,
      login,
      ...(name !== undefined ? { name } : {}),
      ...(profileUrl !== undefined ? { profileUrl } : {}),
      ...(avatar ? { avatarUrl: avatar } : {}),
      observedAt: iso(now()),
    }
  }

  /** A REST repository row in the GraphQL node shape `mapRepositorySummary` reads. */
  function restRepository(payload: unknown): unknown {
    const item = obj(payload, 'repository')
    return {
      nameWithOwner: item.full_name,
      url: item.html_url,
      visibility: item.visibility ?? (item.private === true ? 'private' : 'public'),
      updatedAt: item.updated_at,
      isFork: item.fork,
      isArchived: item.archived,
    }
  }

  /** One `gh repo list` entry: gh's GraphQL `visibility` enum arrives
   *  upper-cased, so the DTO normalizes it before the strict literal guard. */
  function mapRepositorySummary(payload: unknown): GitHubRepositorySummary {
    const item = obj(payload, 'repository')
    return {
      nameWithOwner: str(item.nameWithOwner, 'repository.nameWithOwner', 201),
      url: str(item.url, 'repository.url', 512),
      visibility: literal(
        String(item.visibility ?? '').toLowerCase(),
        ['public', 'private', 'internal'] as const,
        'repository.visibility'
      ),
      updatedAt: requiredIsoTimestamp(item.updatedAt, 'repository.updatedAt'),
      isFork: bool(item.isFork, 'repository.isFork'),
      ...(item.isArchived === true ? { archived: true } : {}),
      observedAt: iso(now()),
    }
  }

  function mapRepository(
    payload: unknown,
    repoId: string,
    parsed: ParsedRemote,
    stale: boolean
  ): GitHubRepository {
    const item = obj(payload, 'repository')
    const owner = str(obj(item.owner, 'repository.owner').login, 'repository.owner.login', 100)
    const name = str(item.name, 'repository.name', 100)
    const visibility =
      item.visibility !== undefined && item.visibility !== null
        ? // The DTO knows two: an enterprise's `internal` repository is not public.
          literal(
            item.visibility === 'internal' ? 'private' : item.visibility,
            ['public', 'private'],
            'repository.visibility'
          )
        : bool(item.private, 'repository.private')
          ? 'private'
          : 'public'
    return {
      repoId,
      provider: 'github',
      host: parsed.host,
      owner,
      name,
      fullName: `${owner}/${name}`,
      defaultBranch: str(item.default_branch, 'repository.default_branch', 256),
      url: str(item.html_url, 'repository.html_url', 512),
      visibility,
      fork: item.fork === undefined ? false : bool(item.fork, 'repository.fork'),
      freshness: stale ? 'stale' : 'fresh',
      observedAt: iso(now()),
    }
  }

  function mapPullRequest(payload: unknown, repoId: string, version: number): GitHubPullRequest {
    const item = obj(payload, 'pullRequest')
    const number = num(item.number, 'pullRequest.number')
    const base = obj(item.base, 'pullRequest.base')
    const baseRepoItem = base.repo
    if (baseRepoItem === undefined || baseRepoItem === null)
      untrusted('pullRequest.base.repo', 'repository')
    const baseRepo = obj(baseRepoItem, 'pullRequest.base.repo')
    const owner = str(obj(baseRepo.owner, 'pullRequest.base.repo.owner').login, 'owner', 100)
    const repo = str(baseRepo.name, 'pullRequest.base.repo.name', 100)
    const head = obj(item.head, 'pullRequest.head')
    const merged = item.merged === undefined ? false : bool(item.merged, 'pullRequest.merged')
    const state = merged
      ? ('merged' as const)
      : literal(item.state, ['open', 'closed'] as const, 'pullRequest.state')
    const labels = arr(item.labels ?? [], 'pullRequest.labels').map((label, index) =>
      str(obj(label, `pullRequest.labels[${index}]`).name, `pullRequest.labels[${index}].name`, 256)
    )
    const updatedAt = requiredIsoTimestamp(item.updated_at, 'pullRequest.updated_at')
    const draft = item.draft === undefined ? false : bool(item.draft, 'pullRequest.draft')
    const authorLogin =
      item.user === undefined || item.user === null
        ? undefined
        : optStr(obj(item.user, 'pullRequest.user').login, 'pullRequest.user.login', 100)
    const body = optStr(item.body, 'pullRequest.body', BODY_MAX)
    return {
      id: pullRequestIdOf(owner, repo, number),
      repoId,
      number,
      host: DEFAULT_HOST,
      owner,
      repo,
      title: str(item.title ?? '', 'pullRequest.title', 1024),
      ...(body !== undefined ? { body } : {}),
      state,
      draft,
      headRef: str(head.ref, 'pullRequest.head.ref', 512),
      headSha: gitSha(head.sha, 'pullRequest.head.sha'),
      baseRef: str(base.ref, 'pullRequest.base.ref', 512),
      baseSha: gitSha(base.sha, 'pullRequest.base.sha'),
      ...(authorLogin !== undefined ? { authorLogin } : {}),
      url: str(item.html_url, 'pullRequest.html_url', 512),
      mergeable:
        item.mergeable === true
          ? 'mergeable'
          : item.mergeable === false
            ? 'conflicting'
            : 'unknown',
      labels,
      version,
      updatedAt,
      observedAt: iso(now()),
    }
  }

  function mapIssue(payload: unknown): GitHubIssue | undefined {
    const item = obj(payload, 'issue')
    // The issues endpoint returns PRs too; they are not issues.
    if (item.pull_request !== undefined) return undefined
    const number = num(item.number, 'issue.number')
    const url = str(item.html_url, 'issue.html_url', 512)
    const ownerRepo = url.match(/\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/(?:issues|pull)\//)
    const milestone =
      item.milestone === undefined || item.milestone === null
        ? undefined
        : str(obj(item.milestone, 'issue.milestone').title, 'issue.milestone.title', 256)
    return {
      id: pullRequestIdOf(ownerRepo?.[1] ?? 'unknown', ownerRepo?.[2] ?? 'unknown', number),
      number,
      title: str(item.title ?? '', 'issue.title', 1024),
      state: literal(item.state, ['open', 'closed'] as const, 'issue.state'),
      url,
      labels: arr(item.labels ?? [], 'issue.labels').map((label, index) =>
        str(obj(label, `issue.labels[${index}]`).name, `issue.labels[${index}].name`, 256)
      ),
      ...(milestone !== undefined ? { milestone } : {}),
      updatedAt: requiredIsoTimestamp(item.updated_at, 'issue.updated_at'),
    }
  }

  /** Page over a server-side page: the cursor is the absolute offset; only
   *  our own offset-multiples produce cursors, so the within-page skip is 0
   *  for well-formed clients. */
  function serverPageOf<T>(items: readonly T[], start: number, limit: number): DevRuntimePage<T> {
    const withinPage = start % limit
    const slice = items.slice(withinPage, withinPage + limit)
    const hasMore =
      items.length > withinPage + slice.length || (items.length === limit && withinPage === 0)
    return {
      items: slice,
      ...(hasMore
        ? { nextCursor: Buffer.from(String(start + slice.length)).toString('base64url') }
        : {}),
      observedAt: iso(now()),
    }
  }

  function offsetOf(cursor: unknown): number {
    const decoded = Number(Buffer.from(String(cursor), 'base64url').toString('utf8'))
    if (!Number.isSafeInteger(decoded) || decoded < 0)
      throw devError('not_found', 'unknown listing cursor')
    return decoded
  }

  function prVersionFor(cacheKey: string, updatedAt: string): number {
    const previous = prVersions.get(cacheKey)
    if (previous !== undefined && previous.updatedAt === updatedAt) return previous.version
    const version = (previous?.version ?? 0) + 1
    prVersions.set(cacheKey, { updatedAt, version })
    return version
  }

  // oxlint-disable-next-line unicorn/consistent-function-scoping -- kept local with the provider's cache state
  function prCacheKey(parts: { owner: string; repo: string; number: number }): string {
    return `pr:${parts.owner}/${parts.repo}#${parts.number}`
  }

  /** Fetch the PR read model: the pull itself is cached; compare (ahead/
   *  behind) and reviews (review decision) decorate the open-state read and
   *  degrade to absent optional fields, never failing the whole read. */
  async function readPullRequest(
    parts: { owner: string; repo: string; number: number },
    refresh: boolean
  ): Promise<GitHubPullRequest> {
    const cacheKey = prCacheKey(parts)
    const payload = await ghJson(
      apiArgs(DEFAULT_HOST, `repos/${parts.owner}/${parts.repo}/pulls/${parts.number}`),
      {
        cacheKey,
        allowCached: !refresh,
      }
    )
    const pr = mapPullRequest(
      payload,
      repoIdForRemote(parts),
      prVersionFor(
        cacheKey,
        requiredIsoTimestamp(obj(payload, 'pullRequest').updated_at, 'pullRequest.updated_at')
      )
    )
    if (pr.state !== 'open') return pr
    let aheadBehind: GitHubAheadBehind | undefined
    try {
      const compare = await ghJson(
        apiArgs(
          DEFAULT_HOST,
          `repos/${parts.owner}/${parts.repo}/compare/${encodeURIComponent(pr.baseRef)}...${pr.headSha}`
        ),
        {
          cacheKey: `${cacheKey}:compare:${encodeURIComponent(pr.baseRef)}...${pr.headSha}`,
          allowCached: !refresh,
          staleFallback: false,
        }
      )
      const compareItem = obj(compare, 'compare')
      aheadBehind = {
        ahead: num(compareItem.ahead_by, 'compare.ahead_by'),
        behind: num(compareItem.behind_by, 'compare.behind_by'),
      }
    } catch {
      aheadBehind = undefined
    }
    let reviewDecision: GitHubPullRequest['reviewDecision']
    try {
      const reviews = decodeJsonList(
        await ghJson(
          apiArgs(
            DEFAULT_HOST,
            `repos/${parts.owner}/${parts.repo}/pulls/${parts.number}/reviews?per_page=100`
          ),
          {
            cacheKey: `${cacheKey}:reviews`,
            allowCached: !refresh,
            staleFallback: false,
          }
        ),
        'reviews'
      )
      reviewDecision = reviewDecisionOf(reviews)
    } catch {
      reviewDecision = undefined
    }
    return {
      ...pr,
      ...(aheadBehind !== undefined ? { aheadBehind } : {}),
      ...(reviewDecision !== undefined ? { reviewDecision } : {}),
    }
  }

  /** The commit last listed by `checks`, whose later pages slice the same list. */
  let listedChecks: { key: string; checks: readonly GitHubCheck[] } | undefined

  /** Every check run on a commit, following GitHub's pages to the end. */
  async function checkRunsFor(
    parts: { owner: string; repo: string },
    headSha: string
  ): Promise<readonly GitHubCheck[]> {
    const checks: GitHubCheck[] = []
    for (let page = 1; page <= CHECK_PAGES_MAX; page += 1) {
      const rows = decodeJsonList(
        await ghJson(
          apiArgs(
            DEFAULT_HOST,
            `repos/${parts.owner}/${parts.repo}/commits/${headSha}/check-runs?per_page=${PAGE_MAX}${page > 1 ? `&page=${page}` : ''}`
          )
        ),
        'check_runs'
      )
      checks.push(...rows.map((entry) => mapCheck(entry)))
      if (rows.length < PAGE_MAX) break
    }
    return checks
  }

  /** A commit's statuses, newest per context. They decorate the check runs: the rollup counts them,
   *  so the list shows them, but a refused read never hides the check runs. */
  async function commitStatusesFor(
    parts: { owner: string; repo: string },
    headSha: string
  ): Promise<readonly GitHubCheck[]> {
    try {
      return decodeJsonList(
        await ghJson(
          apiArgs(
            DEFAULT_HOST,
            `repos/${parts.owner}/${parts.repo}/commits/${headSha}/status?per_page=${PAGE_MAX}`
          )
        ),
        'statuses'
      ).map((entry) => mapCommitStatus(entry))
    } catch {
      return []
    }
  }

  function planEnvelope(
    planId: string,
    operation: DevOperation,
    entry: PlanEntry,
    resource: { kind: string; id: string; generation: number },
    factVersions: Record<string, string>,
    steps: readonly { id: string; kind: string; targetId: string }[],
    blockers: readonly DevError[]
  ): MutationPlan {
    return {
      id: planId,
      operation,
      scope: input.scope,
      resource,
      factVersions,
      steps: steps.map((step) => ({ ...step, dependsOn: [] })),
      blockers: blockers.map((blocker) => ({ code: blocker.code, message: blocker.message })),
      requiredApprovalIds: [],
      digest: entry.digest,
      expiresAt: iso(entry.expiresAt),
    }
  }

  function digestOf(facts: Record<string, unknown>): string {
    return sha256Text(JSON.stringify(facts))
  }

  function livePlan<K extends PlanEntry['kind']>(
    planId: string,
    kind: K
  ): Extract<PlanEntry, { kind: K }> {
    const entry = plans.get(planId)
    if (!entry || entry.expiresAt <= now() || entry.kind !== kind)
      throw devError('plan_stale', 'the plan is unknown, expired, or does not match this operation')
    return entry as Extract<PlanEntry, { kind: K }>
  }

  function requireDigest(entry: PlanEntry, planDigest: unknown): void {
    if (String(planDigest) !== entry.digest)
      throw devError('plan_stale', 'the plan digest does not match the issued plan')
  }

  /** After a verified merge, delete the head branch when it lives in the
   *  base repository and is neither the default nor a protected branch. A
   *  refusal never fails the merge that already happened; it reports false. */
  async function deleteMergedHead(
    parts: { owner: string; repo: string; number: number },
    headRef: string
  ): Promise<boolean> {
    try {
      if (!isBranchName(headRef)) return false
      const raw = obj(
        await ghJson(
          apiArgs(DEFAULT_HOST, `repos/${parts.owner}/${parts.repo}/pulls/${parts.number}`),
          { staleFallback: false }
        ),
        'pullRequest'
      )
      const head = obj(raw.head, 'pullRequest.head')
      const base = obj(raw.base, 'pullRequest.base')
      if (head.repo === null || head.repo === undefined) return false
      const headRepo = obj(head.repo, 'pullRequest.head.repo')
      const baseRepo = obj(base.repo, 'pullRequest.base.repo')
      if (
        str(headRepo.full_name, 'head.full_name', 201) !==
        str(baseRepo.full_name, 'base.full_name', 201)
      )
        return false
      if (headRef === str(baseRepo.default_branch, 'base.default_branch', 256)) return false
      if (protectedRefs.includes(headRef)) return false
      const branch = obj(
        await ghJson(
          apiArgs(
            DEFAULT_HOST,
            `repos/${parts.owner}/${parts.repo}/branches/${encodeURIComponent(headRef)}`
          ),
          { staleFallback: false }
        ),
        'branch'
      )
      if (branch.protected === true) return false
      const deleted = await runGh(
        apiArgs(
          DEFAULT_HOST,
          `repos/${parts.owner}/${parts.repo}/git/refs/heads/${encodeURIComponent(headRef)}`,
          ['--method', 'DELETE']
        )
      )
      return deleted.exitCode === 0
    } catch {
      return false
    }
  }

  function invalidatePullRequestKeys(parts: { owner: string; repo: string; number: number }): void {
    const prefix = prCacheKey(parts)
    for (const key of cache.keys())
      if (key === prefix || key.startsWith(`${prefix}:`)) cache.delete(key)
  }

  const reads: CollaborationReads = { cache: new CappedMap(PROVIDER_CACHE_MAX), epoch: 0 }
  const collaborationContext = {
    scope: input.scope,
    host: DEFAULT_HOST,
    now,
    cacheTtlMs,
    runGh,
    devError,
    classifyGh,
    requireScope,
    resourceOf,
    repoContext,
    remoteOf,
    prIdParts,
    repoIdForRemote,
    ghJson: (args: readonly string[], options?: { staleFallback?: boolean }) =>
      ghJson(args, options ?? {}),
    apiArgs,
    reads,
    invalidatePullRequest: invalidatePullRequestKeys,
  }

  // ── Handlers ──────────────────────────────────────────────────────────────

  const handlers: Partial<Record<DevOperation, (command: DevCommand) => unknown>> = {
    ...createCollaborationHandlers(collaborationContext),

    'dev.github.account': async (command) => {
      requireScope(command)
      devOperationDecoders['dev.github.account'].request(command.body)
      const payload = await ghJson(apiArgs(DEFAULT_HOST, 'user'), { cacheKey: 'account' })
      return mapAccount(payload, DEFAULT_HOST)
    },

    // The authenticated account's repositories: the add-surface's "From GitHub" import source
    // and the source control sidebar. Owned and collaborator repositories come from the
    // viewer's connection, then each organization's own repositories one organization at a
    // time, merged newest-updated first. The ORGANIZATION_MEMBER affiliation is not used: it
    // also returns every private fork that inherits access from an organization, which for an
    // EpicGames member is thousands of strangers' UnrealEngine forks ahead of anything real.
    // Open-membership organizations (EpicGames) are read last with a small allowance, so the
    // client can still offer to show them to members without them crowding the bound.
    // No repository resource and no user text in argv or in the document.
    'dev.github.repositories': async (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.github.repositories'].request(command.body)
      const limit = Math.max(1, Math.min(Number(body.limit ?? REPO_LIST_MAX), REPO_LIST_MAX))
      // Organizations and their repositories come from REST: GraphQL leaves out an organization
      // that restricts OAuth app access (it answers an empty connection, no error) even when the
      // REST API, under the same gh token, lists it and its repositories.
      const organizations = arr(
        await ghJson(apiArgs(DEFAULT_HOST, `user/orgs?per_page=${ORGANIZATION_LIST_MAX}`), {
          cacheKey: 'user-orgs',
          staleFallback: true,
        }),
        'organizations'
      )
        .map((node) => str(obj(node, 'organization').login, 'organization.login', 100))
        .filter((login) => ORGANIZATION_LOGIN.test(login))
      const open = organizations.filter((login) => isOpenMembershipOrganization(login))
      const teams = organizations.filter((login) => !isOpenMembershipOrganization(login))
      const openAllowance = open.length > 0 ? Math.min(OPEN_MEMBERSHIP_ALLOWANCE, limit) : 0
      const regularLimit = limit - openAllowance
      // One organization that refuses (SAML SSO not authorized, trade controls) leaves only
      // its own repositories out.
      const readOrganization = async (login: string, bound: number): Promise<unknown[]> => {
        const entries: unknown[] = []
        // One page size for every page, so page numbers stay aligned.
        const perPage = Math.min(PAGE_MAX, bound)
        try {
          for (let page = 1; entries.length < bound; page += 1) {
            const path = `orgs/${login}/repos?per_page=${perPage}&page=${page}&sort=updated&direction=desc`
            const rows = arr(
              await ghJson(apiArgs(DEFAULT_HOST, path), { cacheKey: path, staleFallback: true }),
              'organization.repositories'
            )
            entries.push(...rows.map((row) => restRepository(row)))
            if (rows.length < perPage) break
          }
        } catch {
          return []
        }
        return entries.slice(0, bound)
      }
      const regular = [
        ...(await readConnection(
          VIEWER_REPOSITORIES_QUERY,
          {},
          ['viewer', 'repositories'],
          regularLimit
        )),
      ]
      for (const login of teams) regular.push(...(await readOrganization(login, regularLimit)))
      const openNodes: unknown[] = []
      for (const login of open) {
        if (openNodes.length >= openAllowance) break
        openNodes.push(...(await readOrganization(login, openAllowance - openNodes.length)))
      }
      const seen = new Set<string>()
      const unique = (entries: readonly GitHubRepositorySummary[]) =>
        entries.filter((entry) => {
          const key = entry.nameWithOwner.toLowerCase()
          if (seen.has(key)) return false
          seen.add(key)
          return true
        })
      const newestFirst = (entries: GitHubRepositorySummary[]) =>
        entries.toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt))
      return [
        ...unique(newestFirst(regular.map((entry) => mapRepositorySummary(entry)))).slice(
          0,
          regularLimit
        ),
        ...unique(newestFirst(openNodes.map((entry) => mapRepositorySummary(entry)))).slice(
          0,
          openAllowance
        ),
      ]
    },

    'dev.github.repository': async (command) => {
      const body = devOperationDecoders['dev.github.repository'].request(command.body)
      const { repoId, record } = repoContext(command)
      const parsed = await remoteOf(record.canonicalRoot, 'origin')
      // Sync now asks for a fresh repository, its pull request lists included.
      if (body.refresh === true) forgetCollaborationReads(reads, parsed)
      const cacheKey = `repo:${parsed.owner}/${parsed.repo}`
      const entry = cache.get(cacheKey)
      const stale =
        entry !== undefined && now() - entry.observedAt < cacheTtlMs && body.refresh !== true
      const payload = await ghJson(apiArgs(parsed.host, `repos/${parsed.owner}/${parsed.repo}`), {
        cacheKey,
        allowCached: stale,
      })
      const repository = mapRepository(payload, repoId, parsed, stale)
      // The default branch's CI state decorates the read; it never fails it.
      const head = await readDefaultBranchHead(collaborationContext, parsed).catch(() => undefined)
      return head ? { ...repository, defaultBranchHead: head } : repository
    },

    'dev.github.pullRequests': async (command) => {
      const body = devOperationDecoders['dev.github.pullRequests'].request(command.body)
      const { record } = repoContext(command)
      const parsed = await remoteOf(record.canonicalRoot, 'origin')
      const state = String(body.state ?? 'open')
      const limit = Math.min(Number(body.limit ?? PAGE_MAX), PAGE_MAX)
      const start = body.cursor !== undefined ? offsetOf(body.cursor) : 0
      const page = Math.floor(start / limit) + 1
      const payload = await ghJson(
        apiArgs(
          parsed.host,
          `repos/${parsed.owner}/${parsed.repo}/pulls?state=${encodeURIComponent(state)}&per_page=${limit}&page=${page}`
        )
      )
      const prs = decodeJsonList(payload, 'pulls').map((entry) =>
        mapPullRequest(entry, record.repoId, 0)
      )
      return serverPageOf(prs, start, limit)
    },

    'dev.github.pullRequest': async (command) => {
      const body = devOperationDecoders['dev.github.pullRequest'].request(command.body)
      requireScope(command)
      const pullRequestId = resourceOf(command, 'pull_request', body.pullRequestId)
      const parts = prIdParts(pullRequestId)
      const pr = await readPullRequest(parts, body.refresh === true)
      return { ...pr, repoId: repoIdForRemote(parts) }
    },

    'dev.github.checks': async (command) => {
      const body = devOperationDecoders['dev.github.checks'].request(command.body)
      requireScope(command)
      const pullRequestId = resourceOf(command, 'pull_request', body.pullRequestId)
      const parts = prIdParts(pullRequestId)
      const sha =
        body.sha !== undefined ? String(body.sha) : (await readPullRequest(parts, false)).headSha
      const limit = Math.min(Number(body.limit ?? PAGE_MAX), PAGE_MAX)
      const start = body.cursor !== undefined ? offsetOf(body.cursor) : 0
      // The whole list is read and sorted here, so a page is a slice of it: the pages after the
      // first slice what that one read instead of asking GitHub for everything again.
      const key = `${parts.owner}/${parts.repo}@${sha}`
      let checks = start > 0 && listedChecks?.key === key ? listedChecks.checks : undefined
      if (checks === undefined) {
        const [runs, statuses] = await Promise.all([
          checkRunsFor(parts, sha),
          commitStatusesFor(parts, sha),
        ])
        checks = [...runs, ...statuses].toSorted((left, right) =>
          left.name.localeCompare(right.name)
        )
        listedChecks = { key, checks }
      }
      const items = checks.slice(start, start + limit)
      return {
        items,
        ...(start + items.length < checks.length
          ? { nextCursor: Buffer.from(String(start + items.length)).toString('base64url') }
          : {}),
        observedAt: iso(now()),
      }
    },

    'dev.github.issues': async (command) => {
      const body = devOperationDecoders['dev.github.issues'].request(command.body)
      const { record } = repoContext(command)
      const parsed = await remoteOf(record.canonicalRoot, 'origin')
      const state = String(body.state ?? 'open')
      const limit = Math.min(Number(body.limit ?? PAGE_MAX), PAGE_MAX)
      const start = body.cursor !== undefined ? offsetOf(body.cursor) : 0
      const page = Math.floor(start / limit) + 1
      const payload = await ghJson(
        apiArgs(
          parsed.host,
          `repos/${parsed.owner}/${parsed.repo}/issues?state=${encodeURIComponent(state)}&per_page=${limit}&page=${page}`
        )
      )
      const issues = decodeJsonList(payload, 'issues')
        .map((entry) => mapIssue(entry))
        .filter((entry): entry is GitHubIssue => entry !== undefined)
      return serverPageOf(issues, start, limit)
    },

    'dev.github.milestones': async (command) => {
      const body = devOperationDecoders['dev.github.milestones'].request(command.body)
      const { record } = repoContext(command)
      const parsed = await remoteOf(record.canonicalRoot, 'origin')
      const state = String(body.state ?? 'open')
      const limit = Math.min(Number(body.limit ?? PAGE_MAX), PAGE_MAX)
      const start = body.cursor !== undefined ? offsetOf(body.cursor) : 0
      const page = Math.floor(start / limit) + 1
      const payload = await ghJson(
        apiArgs(
          parsed.host,
          `repos/${parsed.owner}/${parsed.repo}/milestones?state=${encodeURIComponent(state)}&per_page=${limit}&page=${page}`
        )
      )
      const milestones = decodeJsonList(payload, 'milestones').map((entry) =>
        mapMilestone(entry, parsed.owner, parsed.repo)
      )
      return serverPageOf(milestones, start, limit)
    },

    // ── Push: plan/commit pair ───────────────────────────────────────────

    'dev.github.pushPlan': async (command) => {
      const body = devOperationDecoders['dev.github.pushPlan'].request(command.body)
      const { record } = repoContext(command)
      const worktreeId = String(body.worktreeId)
      const worktree = input.resolveWorktree(worktreeId)
      if (worktree === undefined || worktree.repoId !== record.repoId)
        throw devError('not_found', 'the worktree does not belong to this repository on this node')
      if (worktree.lifecycle !== 'ready')
        throw devError('invalid_state', 'push requires a ready worktree')
      const ref = String(body.ref)
      if (!isBranchName(ref)) throw devError('identity_mismatch', 'ref is not a simple branch name')
      const forced = body.forceWithLease !== undefined
      const resolved = await runGit(['rev-parse', '--verify', `refs/heads/${ref}^{commit}`], {
        cwd: worktree.canonicalRoot,
      }).catch(() => ({ stdout: '', stderr: 'unknown revision', exitCode: 128 }))
      if (resolved.exitCode !== 0)
        throw devError('base_not_found', `ref ${ref} is unknown to this worktree`)
      const localSha = resolved.stdout.trim()
      if (localSha !== String(body.expectedLocalSha))
        throw devError(
          'stale_version',
          'the ref moved on since the caller observed it; re-read before planning'
        )
      const parsed = await remoteOf(worktree.canonicalRoot, 'origin')
      const leaseSha = forced
        ? String((body.forceWithLease as { expectedRemoteSha: string }).expectedRemoteSha)
        : undefined
      if (forced && (leaseSha === undefined || !SHA_PATTERN.test(leaseSha)))
        throw devError('identity_mismatch', 'force push requires the expected remote sha')
      const defaultBranch = record.defaultBranch ?? 'main'
      if (forced && (ref === defaultBranch || protectedRefs.includes(ref)))
        throw devError('force_push_denied', `${ref} is a protected branch; force push is refused`)
      const blockers: DevError[] = []
      const tracking = await runGit(['rev-parse', '--verify', '-q', `refs/remotes/origin/${ref}`], {
        cwd: worktree.canonicalRoot,
      }).catch(() => ({ stdout: '', exitCode: 128, stderr: '' }))
      let remoteSha: string | undefined
      if (tracking.exitCode === 0 && SHA_PATTERN.test(tracking.stdout.trim())) {
        remoteSha = tracking.stdout.trim()
        if (forced && remoteSha !== leaseSha)
          throw devError(
            'stale_version',
            'the remote ref moved on since the expected sha was observed'
          )
        if (!forced && remoteSha !== localSha) {
          const ancestor = await runGit(['merge-base', '--is-ancestor', remoteSha, localSha], {
            cwd: worktree.canonicalRoot,
          }).catch(() => ({ exitCode: 1 }))
          if (ancestor.exitCode !== 0)
            blockers.push({
              code: 'remote_changed',
              retryable: false,
              message: `origin/${ref} is not an ancestor of the local ref; the push would be rejected as non-fast-forward`,
            })
        }
      }
      const planId = randomUUID()
      const digest = digestOf({
        kind: 'push',
        kindOfPush: forced ? 'force' : 'normal',
        repoId: record.repoId,
        worktreeId,
        generation: worktree.generation,
        ref,
        localSha,
        remoteSha: remoteSha ?? null,
        leaseSha: leaseSha ?? null,
        host: parsed.host,
        owner: parsed.owner,
        repo: parsed.repo,
      })
      const entry: PlanEntry = {
        kind: 'push',
        kindOfPush: forced ? 'force' : 'normal',
        repoId: record.repoId,
        worktreeId,
        generation: worktree.generation,
        ref,
        localSha,
        ...(remoteSha !== undefined ? { remoteSha } : {}),
        host: parsed.host,
        owner: parsed.owner,
        repo: parsed.repo,
        expiresAt: now() + PLAN_TTL_MS,
        digest,
      }
      plans.set(planId, entry)
      return planEnvelope(
        planId,
        'dev.github.pushCommit' as DevOperation,
        entry,
        { kind: 'repository', id: record.repoId, generation: worktree.generation },
        {
          localSha,
          ...(remoteSha !== undefined ? { remoteSha } : {}),
          ref,
          repository: `${parsed.owner}/${parsed.repo}`,
        },
        [{ id: 'push', kind: 'git_push', targetId: worktreeId }],
        blockers
      )
    },

    'dev.github.pushCommit': async (command) => {
      const body = devOperationDecoders['dev.github.pushCommit'].request(command.body)
      requireScope(command)
      const entry = livePlan(String(body.planId), 'push')
      requireDigest(entry, body.planDigest)
      const repoId = resourceOf(command, 'repository', entry.repoId)
      if (repoId !== entry.repoId)
        throw devError('identity_mismatch', 'the plan is bound to another repository')
      const worktree = input.resolveWorktree(entry.worktreeId)
      if (worktree === undefined || worktree.repoId !== entry.repoId)
        throw devError('not_found', 'the planned worktree no longer exists on this node')
      if (worktree.lifecycle !== 'ready')
        throw devError('invalid_state', 'push requires a ready worktree')
      if (worktree.generation !== entry.generation)
        throw devError('stale_generation', 'the worktree moved on since the push plan was made')
      // Re-prove every fact at execution time: the push runs from the
      // canonical worktree root only when the ref still points at the planned
      // commit and the remote still resolves to the planned repository.
      const resolved = await runGit(['rev-parse', '--verify', `refs/heads/${entry.ref}^{commit}`], {
        cwd: worktree.canonicalRoot,
      }).catch(() => ({ stdout: '', exitCode: 128, stderr: '' }))
      if (resolved.exitCode !== 0 || resolved.stdout.trim() !== entry.localSha)
        throw devError('stale_version', 'the ref moved on since the push plan was made')
      const parsed = await remoteOf(worktree.canonicalRoot, 'origin')
      if (parsed.host !== entry.host || parsed.owner !== entry.owner || parsed.repo !== entry.repo)
        throw devError('remote_changed', 'the origin remote changed since the push plan was made')
      const hadUpstream = entry.remoteSha !== undefined
      const args = ['push', '-q']
      if (entry.kindOfPush === 'force') {
        if (entry.remoteSha === undefined)
          throw devError(
            'stale_version',
            'force push requires the expected remote sha observed at plan time'
          )
        args.push(`--force-with-lease=refs/heads/${entry.ref}:${entry.remoteSha}`)
      } else if (!hadUpstream) {
        // Upstream selection: a first push binds the tracking ref.
        args.push('-u')
      }
      args.push('origin', `refs/heads/${entry.ref}:refs/heads/${entry.ref}`)
      const pushEnv = await originEnv?.({
        canonicalRoot: worktree.canonicalRoot,
        remote: 'origin',
        operation: 'dev.github.pushCommit',
      })
      const pushed = await runGit(args, {
        cwd: worktree.canonicalRoot,
        timeoutMs: GIT_HOOKED_TIMEOUT_MS,
        maxOutputBytes: 1024 * 1024,
        ...(pushEnv ? { env: pushEnv } : {}),
      }).catch((error: unknown) => ({ stdout: '', exitCode: 128, stderr: String(error) }))
      if (pushed.exitCode !== 0)
        throw httpCredentialRefusal(pushEnv, pushed.stderr) ?? classifyPushFailure(pushed.stderr)
      // Re-read server truth before reporting success. A successful local
      // push is not enough: if verification cannot observe the remote, keep
      // the plan retryable and return a typed failure instead of fabricating
      // the local SHA as server truth.
      const remoteNow = await lsRemoteSha(worktree.canonicalRoot, entry.ref)
      if (remoteNow === undefined)
        throw devError('remote_unavailable', 'push completed but remote verification failed', true)
      plans.delete(String(body.planId))
      return {
        repoId: entry.repoId,
        worktreeId: entry.worktreeId,
        ref: entry.ref,
        remoteName: 'origin',
        headSha: entry.localSha,
        remoteSha: remoteNow,
        forced: entry.kindOfPush === 'force',
        upstreamSet: entry.kindOfPush === 'normal' && !hadUpstream,
        observedAt: iso(now()),
      } satisfies GitPushResult
    },

    // ── PR create: idempotent/reconciled ─────────────────────────────────

    'dev.github.createPullRequest': async (command) => {
      const body = devOperationDecoders['dev.github.createPullRequest'].request(command.body)
      const { record } = repoContext(command)
      const headRef = String(body.headRef)
      const baseRef = String(body.baseRef)
      const title = String(body.title)
      const description = String(body.body)
      if (title.length === 0 || title.length > TITLE_MAX)
        throw devError('invalid_state', `title must be 1..${TITLE_MAX} characters`)
      if (description.length > BODY_MAX)
        throw devError('invalid_state', `body must be at most ${BODY_MAX} characters`)
      if (!isBranchName(headRef) || !isBranchName(baseRef) || headRef === baseRef)
        throw devError('identity_mismatch', 'head/base refs must be distinct simple branch names')
      if (body.draft !== true)
        throw devError('invalid_state', 'pull requests are created as draft in this slice')
      const parsed = await remoteOf(record.canonicalRoot, 'origin')
      const key = sha256Text(
        JSON.stringify([
          command.scope.accountId,
          command.scope.workspaceId,
          command.scope.runtimeNodeId,
          record.repoId,
          parsed.host,
          parsed.owner,
          parsed.repo,
          headRef,
          baseRef,
        ])
      )
      if (creatingPullRequests.has(key))
        throw devError('remote_unavailable', 'a pull request create is already in progress', true)
      creatingPullRequests.add(key)
      const lockFile = join(prCreateLocksDir, `${key}.lock`)
      let lockHandle: number | undefined
      try {
        // A retry always reads server truth first. The durable intent below
        // survives a timeout or process crash, including the interval before
        // GitHub's search has indexed an already-created pull request.
        const existing = await searchOpenPullRequest(parsed, headRef, baseRef)
        if (existing !== undefined) {
          clearPrCreateRecord(key)
          const pr = mapPullRequest(existing, record.repoId, 0)
          return { ...pr, reconciled: true }
        }
        mkdirSync(prCreateLocksDir, { recursive: true, mode: 0o700 })
        chmodSync(prCreateLocksDir, 0o700)
        try {
          lockHandle = openSync(lockFile, 'wx', 0o600)
        } catch (error) {
          if ((error as { code?: string }).code === 'EEXIST')
            throw devError(
              'remote_unavailable',
              'a pull request create may be running on another host process; verify it on GitHub before retrying',
              true
            )
          throw error
        }
        // A concurrent host can complete between the first read and our lock.
        const afterLock = await searchOpenPullRequest(parsed, headRef, baseRef)
        if (afterLock !== undefined) {
          clearPrCreateRecord(key)
          const pr = mapPullRequest(afterLock, record.repoId, 0)
          return { ...pr, reconciled: true }
        }
        const intentStore = prCreateStoreFor(key)
        if (readdirSync(prCreateDir).some((file) => file.startsWith(`${key}.json.corrupt-`)))
          throw devError(
            'corrupt_state',
            'an earlier pull request create record needs manual recovery before another create'
          )
        if (intentStore.load().records.length > 0)
          throw devError(
            'remote_unavailable',
            'an earlier pull request create has an unknown outcome; verify it on GitHub before another create',
            true
          )
        // Persist before the external side effect. A crash after this save
        // can block a create that never reached GitHub, but cannot duplicate
        // one whose response was lost.
        intentStore.save([{ startedAt: iso(now()) }])
        /** Reconcile after a delivery whose outcome is unknown. A visible
         *  exact match clears the intent and returns reconciled; anything
         *  else keeps the durable intent in place (the fence) and rethrows. */
        const reconcileOrKeep = async (failure: DevError): Promise<unknown> => {
          const recovered = await searchOpenPullRequest(parsed, headRef, baseRef)
          if (recovered === undefined) throw failure
          const pr = mapPullRequest(recovered, record.repoId, 0)
          clearPrCreateRecord(key)
          return { ...pr, reconciled: true }
        }
        // The POST runs through the raw transport (not ghJson): the durable
        // intent's fate depends on the shape of the transport failure, which
        // ghJson collapses into a typed error before throwing.
        let post: GhRunResult
        try {
          post = await runGh(
            apiArgs(parsed.host, `repos/${parsed.owner}/${parsed.repo}/pulls`, [
              '--method',
              'POST',
              '-f',
              `title=${title}`,
              '-f',
              `body=${description}`,
              '-f',
              `head=${parsed.owner}:${headRef}`,
              '-f',
              `base=${baseRef}`,
              '-F',
              'draft=true',
            ])
          )
        } catch (error) {
          // The transport died before a verdict (e.g. an output-budget
          // kill): the request may still have been delivered, so this is
          // ambiguous delivery, never a deterministic refusal.
          const candidate = error as { code?: unknown; message?: unknown }
          const failure =
            candidate && typeof candidate.code === 'string' && typeof candidate.message === 'string'
              ? (error as DevError)
              : devError(
                  'remote_unavailable',
                  'the pull request create transport failed mid-flight',
                  true
                )
          return await reconcileOrKeep(failure)
        }
        if (post.exitCode !== 0) {
          const failure = classifyGh(post, 'pull request create')
          if (deterministicPrCreateRefusal(post)) {
            // Definitive, zero-side-effect refusal (#597): GitHub evaluated
            // the request (or never received it) and refused it, so it
            // created nothing. An "already exists" body still reconciles; a
            // pure validation refusal releases the durable intent so the
            // head/base pair stays usable, instead of wedging until manual
            // file recovery.
            let visible: unknown
            try {
              visible = await searchOpenPullRequest(parsed, headRef, baseRef)
            } catch {
              // The refusal itself already proves non-creation; a failing
              // verification read must not mask the typed refusal.
            }
            if (visible !== undefined) {
              const pr = mapPullRequest(visible, record.repoId, 0)
              clearPrCreateRecord(key)
              return { ...pr, reconciled: true }
            }
            clearPrCreateRecord(key)
            throw failure
          }
          // Ambiguous delivery (timeout, 5xx, lost network): GitHub may have
          // created the pull request. If no exact match is visible yet, leave
          // the durable intent in place and refuse another POST.
          return await reconcileOrKeep(failure)
        }
        let created: unknown
        try {
          created = JSON.parse(post.stdout)
        } catch {
          // Unreadable success output: the POST may have created the pull
          // request, so this is ambiguous — the durable intent stays.
          throw devError('corrupt_state', 'gh returned output that is not valid JSON')
        }
        const accepted = mapPullRequest(created, record.repoId, 0)
        if (
          accepted.headRef !== headRef ||
          accepted.baseRef !== baseRef ||
          accepted.state !== 'open'
        )
          throw devError('corrupt_state', 'GitHub returned a pull request for another head or base')
        const verified = await searchOpenPullRequest(parsed, headRef, baseRef)
        if (verified === undefined)
          throw devError(
            'remote_unavailable',
            'pull request creation was accepted but server verification is pending',
            true
          )
        const pr = mapPullRequest(verified, record.repoId, 0)
        clearPrCreateRecord(key)
        return { ...pr, reconciled: false }
      } finally {
        // Whatever the outcome, GitHub may now list a pull request the cache does not.
        forgetCollaborationReads(reads, parsed)
        if (lockHandle !== undefined) {
          closeSync(lockHandle)
          unlinkSync(lockFile)
        }
        creatingPullRequests.delete(key)
      }
    },

    // ── PR metadata update: plan/commit pair ─────────────────────────────

    'dev.github.updatePlan': async (command) => {
      const body = devOperationDecoders['dev.github.updatePlan'].request(command.body)
      requireScope(command)
      const pullRequestId = resourceOf(command, 'pull_request', body.pullRequestId)
      const parts = prIdParts(pullRequestId)
      const pr = await readPullRequest(parts, false)
      if (pr.version !== Number(body.expectedVersion))
        throw devError(
          'stale_version',
          'the pull request read model moved on; refresh before planning'
        )
      const patch = body.patch as Record<string, unknown>
      const normalizedPatch: Record<string, unknown> = {}
      for (const key of ['title', 'body', 'draft', 'baseRef', 'state'] as const)
        if (patch[key] !== undefined) normalizedPatch[key] = patch[key]
      if (Object.keys(normalizedPatch).length === 0)
        throw devError('invalid_state', 'the patch carries no supported fields')
      const digest = digestOf({
        kind: 'pr-update',
        pullRequestId,
        expectedUpdatedAt: pr.updatedAt,
        patch: normalizedPatch,
      })
      const entry: PlanEntry = {
        kind: 'pr-update',
        pullRequestId,
        expectedUpdatedAt: pr.updatedAt,
        patch: normalizedPatch,
        expiresAt: now() + PLAN_TTL_MS,
        digest,
      }
      const planId = randomUUID()
      plans.set(planId, entry)
      return planEnvelope(
        planId,
        'dev.github.updateCommit' as DevOperation,
        entry,
        { kind: 'pull_request', id: pullRequestId, generation: 0 },
        { updatedAt: pr.updatedAt, headSha: pr.headSha },
        [{ id: 'pr-update', kind: 'github_pr_update', targetId: pullRequestId }],
        []
      )
    },

    'dev.github.updateCommit': async (command) => {
      const body = devOperationDecoders['dev.github.updateCommit'].request(command.body)
      requireScope(command)
      const entry = livePlan(String(body.planId), 'pr-update')
      requireDigest(entry, body.planDigest)
      const pullRequestId = resourceOf(command, 'pull_request', entry.pullRequestId)
      if (pullRequestId !== entry.pullRequestId)
        throw devError('identity_mismatch', 'the plan is bound to another pull request')
      const parts = prIdParts(entry.pullRequestId)
      // Re-read server truth: refuse when the PR moved on since the plan.
      const current = await readPullRequest(parts, true)
      if (current.updatedAt !== entry.expectedUpdatedAt)
        throw devError('stale_version', 'the pull request moved on since the plan was made')
      const patch = entry.patch
      if (patch.state !== undefined && current.state === 'merged')
        throw devError('invalid_state', 'a merged pull request cannot be closed or reopened')
      // REST PATCH cannot change draft state; GraphQL owns that half.
      if (typeof patch.draft === 'boolean' && patch.draft !== current.draft) {
        await applyDraftState(collaborationContext, parts, patch.draft)
        forgetCollaborationReads(reads, parts)
      }
      const extra: string[] = ['--method', 'PATCH']
      if (patch.title !== undefined)
        extra.push('-f', `title=${String(patch.title).slice(0, TITLE_MAX)}`)
      if (patch.body !== undefined)
        extra.push('-f', `body=${String(patch.body).slice(0, BODY_MAX)}`)
      if (patch.baseRef !== undefined) {
        const baseRef = String(patch.baseRef)
        if (!isBranchName(baseRef))
          throw devError('identity_mismatch', 'baseRef is not a simple branch name')
        extra.push('-f', `base=${baseRef}`)
      }
      if (patch.state === 'open' || patch.state === 'closed')
        extra.push('-f', `state=${patch.state}`)
      const cacheKey = prCacheKey(parts)
      // A draft-only change has no REST fields: GitHub rejects an empty PATCH,
      // so re-read server truth instead.
      const updated = await ghJson(
        apiArgs(
          DEFAULT_HOST,
          `repos/${parts.owner}/${parts.repo}/pulls/${parts.number}`,
          extra.length > 2 ? extra : []
        ),
        { staleFallback: false }
      )
      invalidatePullRequestKeys(parts)
      forgetCollaborationReads(reads, parts)
      const pr = mapPullRequest(
        updated,
        repoIdForRemote(parts),
        prVersionFor(
          cacheKey,
          requiredIsoTimestamp(obj(updated, 'pullRequest').updated_at, 'pullRequest.updated_at')
        )
      )
      plans.delete(String(body.planId))
      return pr
    },

    // ── PR merge: plan/commit pair ───────────────────────────────────────

    'dev.github.mergePlan': async (command) => {
      const body = devOperationDecoders['dev.github.mergePlan'].request(command.body)
      requireScope(command)
      const pullRequestId = resourceOf(command, 'pull_request', body.pullRequestId)
      const parts = prIdParts(pullRequestId)
      // Merge planning reads server truth fresh: draft/mergeable state is a
      // safety input, not a display model.
      const pr = await readPullRequest(parts, true)
      if (pr.state !== 'open')
        throw devError('invalid_state', `the pull request is ${pr.state}, not open`)
      if (pr.draft) throw devError('invalid_state', 'draft pull requests cannot be merged')
      if (pr.headSha !== String(body.expectedHeadSha))
        throw devError(
          'stale_version',
          'the pull request head moved on since the caller observed it'
        )
      const method = body.method as 'merge' | 'squash' | 'rebase'
      const blockers: DevError[] = []
      if (pr.mergeable === 'conflicting')
        blockers.push({
          code: 'conflicted',
          retryable: false,
          message: 'the pull request has merge conflicts with its base',
        })
      if (pr.reviewDecision === 'changes_requested')
        blockers.push({
          code: 'invalid_state',
          retryable: false,
          message: 'a review requests changes; resolve it before merging',
        })
      let checks: readonly GitHubCheck[] = []
      try {
        checks = await checkRunsFor(parts, pr.headSha)
      } catch {
        checks = []
      }
      for (const check of checks) {
        if (
          check.status !== 'completed' ||
          check.conclusion === 'failure' ||
          check.conclusion === 'timed_out'
        )
          blockers.push({
            code: 'invalid_state',
            retryable: false,
            message: `check ${check.name} is ${check.conclusion ?? check.status}`,
          })
      }
      const deleteBranch = body.deleteBranch === true
      const digest = digestOf({
        kind: 'pr-merge',
        pullRequestId,
        headSha: pr.headSha,
        method,
        ...(deleteBranch ? { deleteBranch } : {}),
        blockers,
      })
      const entry: PlanEntry = {
        kind: 'pr-merge',
        pullRequestId,
        headSha: pr.headSha,
        method,
        deleteBranch,
        blockers,
        expiresAt: now() + PLAN_TTL_MS,
        digest,
      }
      const planId = randomUUID()
      plans.set(planId, entry)
      return planEnvelope(
        planId,
        'dev.github.mergeCommit' as DevOperation,
        entry,
        { kind: 'pull_request', id: pullRequestId, generation: 0 },
        { headSha: pr.headSha, method },
        [{ id: 'pr-merge', kind: 'github_pr_merge', targetId: pullRequestId }],
        blockers
      )
    },

    'dev.github.mergeCommit': async (command) => {
      const body = devOperationDecoders['dev.github.mergeCommit'].request(command.body)
      requireScope(command)
      const entry = livePlan(String(body.planId), 'pr-merge')
      requireDigest(entry, body.planDigest)
      const pullRequestId = resourceOf(command, 'pull_request', entry.pullRequestId)
      if (pullRequestId !== entry.pullRequestId)
        throw devError('identity_mismatch', 'the plan is bound to another pull request')
      const parts = prIdParts(entry.pullRequestId)
      const current = await readPullRequest(parts, true)
      if (current.state !== 'open')
        throw devError('invalid_state', `the pull request is ${current.state}, not open`)
      if (current.headSha !== entry.headSha)
        throw devError(
          'stale_version',
          'the pull request head moved on since the merge plan was made'
        )
      refuseBlocked(entry.blockers)
      const merged = await ghJson(
        apiArgs(DEFAULT_HOST, `repos/${parts.owner}/${parts.repo}/pulls/${parts.number}/merge`, [
          '--method',
          'PUT',
          '-f',
          `merge_method=${entry.method}`,
          '-f',
          `sha=${entry.headSha}`,
        ]),
        { staleFallback: false }
      )
      obj(merged, 'mergeResult')
      invalidatePullRequestKeys(parts)
      forgetCollaborationReads(reads, parts)
      // The merge landed: a read that fails after it must not report it as failed.
      const pr = await readPullRequest(parts, true).catch(() => ({
        ...current,
        state: 'merged' as const,
      }))
      plans.delete(String(body.planId))
      if (!entry.deleteBranch || pr.state !== 'merged') return pr
      return { ...pr, headBranchDeleted: await deleteMergedHead(parts, pr.headRef) }
    },

    // ── Update branch (merge base into the PR branch): plan/commit pair ──

    'dev.github.updateBranchPlan': async (command) => {
      const body = devOperationDecoders['dev.github.updateBranchPlan'].request(command.body)
      requireScope(command)
      const pullRequestId = resourceOf(command, 'pull_request', body.pullRequestId)
      const parts = prIdParts(pullRequestId)
      const worktreeId = String(body.worktreeId)
      const worktree = input.resolveWorktree(worktreeId)
      if (worktree === undefined)
        throw devError('not_found', 'the worktree does not exist on this runtime node')
      if (worktree.generation !== Number(body.expectedGeneration))
        throw devError('stale_generation', 'the worktree generation does not match the request')
      if (worktree.lifecycle !== 'ready')
        throw devError('invalid_state', 'update branch requires a ready worktree')
      if (String(body.strategy) !== 'merge')
        throw devError(
          'unsupported_capability',
          'only the merge strategy exists in this slice; rebase requires the explicit force flow'
        )
      const pr = await readPullRequest(parts, false)
      if (pr.headSha !== String(body.expectedHeadSha))
        throw devError(
          'stale_version',
          'the pull request head moved on since the caller observed it'
        )
      // The caller's stated base is the working base. A mismatch with the
      // GitHub-reported base is expected whenever the base is only known
      // remotely (it is re-verified at commit time, and the local existence
      // check below reports `base_not_found` until a fetch brings it in).
      const baseSha = String(body.expectedBaseSha)
      const parsed = await remoteOf(worktree.canonicalRoot, 'origin')
      if (parsed.owner !== parts.owner || parsed.repo !== parts.repo)
        throw devError(
          'identity_mismatch',
          'the worktree is not a checkout of the pull request repository'
        )
      const headNow = await runGit(['rev-parse', 'HEAD'], { cwd: worktree.canonicalRoot }).catch(
        () => ({
          stdout: '',
          exitCode: 128,
          stderr: '',
        })
      )
      if (headNow.exitCode !== 0 || headNow.stdout.trim() !== pr.headSha)
        throw devError('invalid_state', 'the worktree HEAD is not the pull request head')
      const blockers: DevError[] = []
      const dirty = await runGit(['status', '--porcelain=v1', '-z'], {
        cwd: worktree.canonicalRoot,
      })
      if (dirty.exitCode !== 0 || dirty.stdout.length > 0)
        blockers.push({
          code: 'dirty',
          retryable: false,
          message: 'the worktree has uncommitted changes; commit or discard them first',
        })
      const baseObject = await runGit(['rev-parse', '--verify', '-q', `${baseSha}^{commit}`], {
        cwd: worktree.canonicalRoot,
      }).catch(() => ({ stdout: '', exitCode: 128, stderr: '' }))
      if (baseObject.exitCode === 0) {
        const behind = await runGit(['rev-list', '--count', `${pr.headSha}..${baseSha}`], {
          cwd: worktree.canonicalRoot,
        }).catch(() => ({ stdout: '', exitCode: 128 }))
        if (behind.exitCode === 0 && Number(behind.stdout.trim()) === 0)
          blockers.push({
            code: 'already_completed',
            retryable: false,
            message: 'the branch already contains the base; nothing to update',
          })
      } else {
        blockers.push({
          code: 'base_not_found',
          retryable: false,
          message: 'the base commit is unknown locally; fetch before updating',
        })
      }
      const digest = digestOf({
        kind: 'update-branch',
        pullRequestId,
        worktreeId,
        generation: worktree.generation,
        strategy: 'merge',
        headSha: pr.headSha,
        baseSha: baseSha,
      })
      const entry: PlanEntry = {
        kind: 'update-branch',
        pullRequestId,
        worktreeId,
        generation: worktree.generation,
        strategy: 'merge',
        headSha: pr.headSha,
        baseSha: baseSha,
        expiresAt: now() + PLAN_TTL_MS,
        digest,
      }
      const planId = randomUUID()
      plans.set(planId, entry)
      return planEnvelope(
        planId,
        'dev.github.updateBranchCommit' as DevOperation,
        entry,
        { kind: 'pull_request', id: pullRequestId, generation: worktree.generation },
        { headSha: pr.headSha, baseSha: baseSha, worktreeId },
        [{ id: 'update-branch', kind: 'git_merge', targetId: worktreeId }],
        blockers
      )
    },

    'dev.github.updateBranchCommit': async (command) => {
      const body = devOperationDecoders['dev.github.updateBranchCommit'].request(command.body)
      requireScope(command)
      const entry = livePlan(String(body.planId), 'update-branch')
      requireDigest(entry, body.planDigest)
      const pullRequestId = resourceOf(command, 'pull_request', entry.pullRequestId)
      if (pullRequestId !== entry.pullRequestId)
        throw devError('identity_mismatch', 'the plan is bound to another pull request')
      const worktree = input.resolveWorktree(entry.worktreeId)
      if (worktree === undefined)
        throw devError('not_found', 'the planned worktree no longer exists on this node')
      if (worktree.lifecycle !== 'ready')
        throw devError('invalid_state', 'update branch requires a ready worktree')
      if (worktree.generation !== entry.generation)
        throw devError('stale_generation', 'the worktree moved on since the plan was made')
      const headNow = await runGit(['rev-parse', 'HEAD'], { cwd: worktree.canonicalRoot }).catch(
        () => ({
          stdout: '',
          exitCode: 128,
          stderr: '',
        })
      )
      if (headNow.exitCode !== 0 || headNow.stdout.trim() !== entry.headSha)
        throw devError('stale_version', 'the worktree HEAD moved on since the plan was made')
      const dirty = await runGit(['status', '--porcelain=v1', '-z'], {
        cwd: worktree.canonicalRoot,
      })
      if (dirty.exitCode !== 0 || dirty.stdout.length > 0)
        throw devError(
          'dirty',
          'the worktree has uncommitted changes; the plan expected a clean tree'
        )
      const merge = await runGit(['merge', '--no-edit', entry.baseSha], {
        cwd: worktree.canonicalRoot,
        maxOutputBytes: 1024 * 1024,
      })
      if (merge.exitCode !== 0) {
        // Conflict: leave the state exactly as git produced it (recoverable,
        // never silently aborted or reset) and report the exact paths plus the
        // explicit abort/continue actions.
        // Every kind of conflict (also deleted on one side), and nothing else.
        const unmerged = await runGit(['diff', '--name-only', '--diff-filter=U', '-z'], {
          cwd: worktree.canonicalRoot,
        })
        const conflicted = [...new Set(unmerged.stdout.split(NUL).filter((path) => path !== ''))]
        if (conflicted.length > 0) {
          plans.delete(String(body.planId))
          return {
            pullRequestId: entry.pullRequestId,
            worktreeId: entry.worktreeId,
            strategy: 'merge',
            state: 'conflicted',
            previousHeadSha: entry.headSha,
            conflictedPaths: conflicted,
            recovery: {
              abort: 'git merge --abort restores the pre-merge branch state',
              continue: 'resolve the conflicted paths, stage them, and commit the merge',
            },
            observedAt: iso(now()),
          } satisfies GitUpdateBranchResult
        }
        throw devError(
          'invalid_state',
          redactCredentials(merge.stderr.trim().slice(0, 512) || 'merge failed')
        )
      }
      const mergedHead = await runGit(['rev-parse', 'HEAD'], { cwd: worktree.canonicalRoot })
      plans.delete(String(body.planId))
      return {
        pullRequestId: entry.pullRequestId,
        worktreeId: entry.worktreeId,
        strategy: 'merge',
        state: 'merged',
        previousHeadSha: entry.headSha,
        headSha: mergedHead.stdout.trim(),
        observedAt: iso(now()),
      } satisfies GitUpdateBranchResult
    },
  }

  async function lsRemoteSha(canonicalRoot: string, ref: string): Promise<string | undefined> {
    const lsEnv = await originEnv?.({
      canonicalRoot,
      remote: 'origin',
      operation: 'github.lsRemote',
    })
    const listing = await runGit(['ls-remote', 'origin', `refs/heads/${ref}`], {
      cwd: canonicalRoot,
      timeoutMs: GIT_CHILD_TIMEOUT_MS,
      maxOutputBytes: 1024 * 1024,
      ...(lsEnv ? { env: lsEnv } : {}),
    }).catch(() => ({ stdout: '', exitCode: 128, stderr: '' }))
    const entry = listing.stdout.trim().split('\t')[0]?.trim()
    return listing.exitCode === 0 && entry !== undefined && SHA_PATTERN.test(entry)
      ? entry
      : undefined
  }

  async function searchOpenPullRequest(
    parsed: { host: string; owner: string; repo: string },
    headRef: string,
    baseRef: string
  ): Promise<unknown> {
    const query = `head=${encodeURIComponent(`${parsed.owner}:${headRef}`)}&base=${encodeURIComponent(baseRef)}&state=open`
    const payload = await ghJson(
      apiArgs(parsed.host, `repos/${parsed.owner}/${parsed.repo}/pulls?${query}`),
      { staleFallback: false }
    )
    return decodeJsonList(payload, 'pulls').find((candidate) => {
      const pr = mapPullRequest(candidate, '', 0)
      const head = obj(obj(candidate, 'pullRequest').head, 'pullRequest.head')
      const headRepo = obj(head.repo, 'pullRequest.head.repo')
      const headOwner = str(
        obj(headRepo.owner, 'pullRequest.head.repo.owner').login,
        'head owner',
        100
      )
      return (
        pr.state === 'open' &&
        pr.owner === parsed.owner &&
        pr.repo === parsed.repo &&
        pr.headRef === headRef &&
        pr.baseRef === baseRef &&
        headOwner === parsed.owner
      )
    })
  }

  function clearPrCreateRecord(key: string): void {
    const store = prCreateStoreFor(key)
    if (store.load().records.length > 0) store.save([])
  }

  function prCreateStoreFor(key: string) {
    return createDurableJsonStore<PrCreateRecord>({
      file: join(prCreateDir, `${key}.json`),
      schemaVersion: 1,
      label: 'GitHub PR create',
    })
  }

  let registeredCommands = 0
  for (const [operation, handler] of Object.entries(handlers)) {
    if (!handler) continue
    input.authority.registerCommandProvider(operation as DevOperation, async (command) => {
      try {
        return await handler(command)
      } catch (error) {
        throw mapGithubError(error)
      }
    })
    registeredCommands += 1
  }
  return { commands: Object.keys(handlers) as DevOperation[], registeredCommands }
}
