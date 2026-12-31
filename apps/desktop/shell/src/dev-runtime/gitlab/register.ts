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
import { CappedMap, ExpiringMap, PROVIDER_CACHE_MAX } from '../bounded-map'
import { randomUUID } from 'node:crypto'

import type {
  DevCommand,
  DevError,
  DevOperation,
  DevRuntimePage,
  GitHubAccount,
  GitHubActor,
  GitHubBranch,
  GitHubCheck,
  GitHubCheckLog,
  GitHubCommitSummary,
  GitHubCompare,
  GitHubLabel,
  GitHubMergeMethod,
  GitHubPullRequest,
  GitHubPullRequestSummary,
  GitHubRepository,
  GitHubRepositorySummary,
  GitHubRerunResult,
  GitHubTimelineItem,
  MutationPlan,
} from '../../../../../../packages/types/src/dev-runtime'
import { devOperationDecoders } from '../../../../../../packages/types/src/dev-runtime'
import { glabTokenEnv, hostnameArg } from '../connections/transport-env'
import { isBranchName } from '../git/branch-name'
import { runGit } from '../worktrees/git-run'
import { BODY_MAX, cleanText, graphqlData } from '../github/graphql'
import {
  arr,
  avatarUrl,
  gitSha,
  literal,
  num,
  obj,
  optStr,
  requiredIsoTimestamp,
  str,
} from '../github/untrusted'
import {
  gidTail,
  CACHE_TTL_MS,
  COMMITS_QUERY,
  DEFAULT_HOST,
  DISCUSSIONS_QUERY,
  HEAD_JOBS_QUERY,
  LABELS_QUERY,
  LIST_CACHE_TTL_MS,
  LOGIN_PATTERN,
  LOG_READ_BUDGET,
  LOG_TAIL_MAX,
  MAX_CONCURRENT_PER_HOST,
  MEMBERS_QUERY,
  METADATA_CACHE_TTL_MS,
  MR_ID_PATTERN,
  MR_LIST_QUERY,
  MR_QUERY,
  PLAN_TTL_MS,
  READ_BUDGET,
  REF_PIPELINE_QUERY,
  SHA_JOBS_QUERY,
  TITLE_MAX,
  actorOf,
  blocker,
  bounded,
  defaultRunGlab,
  digestOf,
  displayTitle,
  encodeCursor,
  idsOf,
  iso,
  lineInPatch,
  mapDiff,
  mapDiscussions,
  mapJob,
  mapMergeRequest,
  nodes,
  parseGitLabRemote,
  parseRetryAfterSeconds,
  patchCounts,
  pipelineState,
  projectId,
  redact,
  settingsFromProject,
} from './register-support'
import type {
  GitLabRegistrarInput,
  GlabRunResult,
  GlabRunner,
  ParsedGitLabRemote,
  Parts,
  Plan,
  ProjectSettings,
} from './register-support'
import { devError, refuseBlocked } from '../dev-error'
export { parseGitLabRemote, pipelineState, displayTitle } from './register-support'
export type { GlabRunner, GitLabRegistrarInput } from './register-support'

/** One `dev.gitlab.repositories` page: GitLab's REST ceiling. */
const REPOSITORIES_PAGE_MAX = 100

export function registerGitlabRuntime(input: GitLabRegistrarInput): {
  commands: readonly DevOperation[]
  registeredCommands: number
} {
  const now = input.now ?? Date.now
  const baseRunGlab = input.runGlab ?? defaultRunGlab
  // Every glab child resolves its host's workspace connection (token env for
  // this child only); no binding is the device's own `glab auth`.
  const runGlab: GlabRunner = async (args, options) => {
    const resolution = input.resolveGitHosting?.({
      host: hostnameArg(args) ?? DEFAULT_HOST,
      operation: 'gitlab.api',
    })
    const env = resolution ? glabTokenEnv(resolution) : undefined
    return baseRunGlab(args, env ? { ...options, env } : options)
  }
  const explicitCacheTtl = input.cacheTtlMs !== undefined
  const cacheTtlMs = input.cacheTtlMs ?? CACHE_TTL_MS
  const ttlFor = (tier: 'short' | 'list' | 'metadata'): number => {
    if (cacheTtlMs <= 0) return 0
    if (explicitCacheTtl) return cacheTtlMs
    return tier === 'metadata'
      ? METADATA_CACHE_TTL_MS
      : tier === 'list'
        ? LIST_CACHE_TTL_MS
        : CACHE_TTL_MS
  }
  const trustedHosts = [...new Set([...(input.trustedHosts ?? []), DEFAULT_HOST])]
  const plans = new ExpiringMap<Plan>(now)
  const cache = new CappedMap<{ value: unknown; at: number }>(PROVIDER_CACHE_MAX)
  const inFlight = new Map<string, Promise<unknown>>()
  const rateLimitedUntil = new Map<string, number>()
  const hostLanes = new Map<string, { active: number; queue: Array<() => void> }>()
  const STALEABLE: ReadonlySet<DevError['code']> = new Set([
    'rate_limited',
    'remote_unavailable',
    'timeout',
  ])
  const versions = new Map<string, { updatedAt: string; version: number }>()
  /** The parts of a review that reached GitLab before it stopped halfway, per merge request: the
   *  app keeps the draft after a failure, and the retry posts only what is missing. Kept as long
   *  as a plan: a review written later that says the same is a new one. */
  const postedReviews = new Map<string, { at: number; parts: Map<string, number> }>()
  /** Host per project path, learned from the registered remotes. */
  const hosts = new Map<string, string>()

  function withHostSlot<T>(host: string, fn: () => Promise<T>): Promise<T> {
    let lane = hostLanes.get(host)
    if (!lane) {
      lane = { active: 0, queue: [] }
      hostLanes.set(host, lane)
    }
    const run = async (): Promise<T> => {
      try {
        return await fn()
      } finally {
        lane.active -= 1
        const next = lane.queue.shift()
        if (next) {
          lane.active += 1
          next()
        }
      }
    }
    if (lane.active < MAX_CONCURRENT_PER_HOST) {
      lane.active += 1
      return run()
    }
    return new Promise<T>((resolve, reject) => {
      lane.queue.push(() => {
        void run().then(resolve, reject)
      })
    })
  }

  /** When each key prefix was last forgotten: a read of one of its keys that started before then
   *  must neither cache what it saw nor be handed to a reader that asks after it. Reads of
   *  anything else are untouched, so a write costs no other project a second read. */
  const forgotten = new Map<string, number>()
  let epoch = 0
  function deleteCachePrefix(prefix: string): void {
    epoch += 1
    forgotten.set(prefix, epoch)
    for (const reads of [cache, inFlight])
      for (const key of reads.keys()) if (key.startsWith(prefix)) reads.delete(key)
  }
  function forgottenSince(key: string, startedIn: number): boolean {
    for (const [prefix, at] of forgotten) if (at > startedIn && key.startsWith(prefix)) return true
    return false
  }

  function forgetProjectReads(fullPath: string): void {
    deleteCachePrefix(`project:${fullPath}`)
    deleteCachePrefix(`branch:${fullPath}:`)
    deleteCachePrefix(`refPipeline:${fullPath}:`)
  }

  function forgetSummaries(fullPath: string): void {
    deleteCachePrefix(`summaries:${fullPath}:`)
  }

  function forgetMergeRequest(parts: Parts): void {
    forgetSummaries(parts.fullPath)
    deleteCachePrefix(`mr:${parts.fullPath}!${parts.iid}:`)
    deleteCachePrefix(`checks:${parts.fullPath}!${parts.iid}:`)
  }

  function requireScope(command: DevCommand): void {
    if (
      command.scope.accountId !== input.scope.accountId ||
      command.scope.workspaceId !== input.scope.workspaceId ||
      command.scope.runtimeNodeId !== input.scope.runtimeNodeId
    )
      throw devError('unauthorized', 'gitlab scope is not authorized on this runtime node')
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

  function classify(result: GlabRunResult, operation: string): DevError {
    const stderr = redact(result.stderr.trim().slice(0, 512))
    // Matched without the URLs glab quotes: a request for merge request 401 is not a refusal.
    const words = stderr.replace(/https?:\/\/\S+/gi, '')
    // Only the status glab names, never a number in the merge request it repeats.
    const status = /\bHTTP (\d{3})\b/i.exec(words)?.[1] ?? /^glab: (\d{3}) /m.exec(words)?.[1] ?? ''
    if (result.spawnCode === 'capability_unavailable')
      return devError(
        'capability_unavailable',
        'the glab CLI is not available; install and authenticate it to use GitLab operations',
        true
      )
    // The bounded runner ends a glab that never answers with a signal, so it exits without a word.
    if (result.exitCode === 143 || result.exitCode === 137)
      return devError('timeout', `${operation} took too long; GitLab did not answer`, true)
    if (status === '401' || /unauthorized|not authenticated|glab auth login/i.test(words))
      return devError('unauthenticated', `glab is not authenticated for this operation: ${stderr}`)
    if (status === '429' || /rate limit/i.test(words))
      return devError('rate_limited', `GitLab rate limit was hit: ${stderr}`, true)
    if (status === '404' || /not found/i.test(words))
      return devError('not_found', `${operation} target was not found: ${stderr}`)
    if (status === '403' || /forbidden/i.test(words))
      return devError('unauthorized', `GitLab refused the operation: ${stderr}`)
    if (/^40[0569]$|^422$/.test(status) || /conflict|unprocessable/i.test(words))
      return devError('invalid_state', `GitLab rejected the request: ${stderr}`)
    if (
      status.startsWith('5') ||
      /could not resolve|dial tcp|connection refused|timeout|network/i.test(words)
    )
      return devError('remote_unavailable', `GitLab was unreachable: ${stderr}`, true)
    return devError(
      'invalid_state',
      `${operation} failed: ${stderr || `glab exited ${result.exitCode}`}`
    )
  }

  function hostOf(fullPath: string): string {
    return hosts.get(fullPath) ?? DEFAULT_HOST
  }

  async function rest(
    host: string,
    path: string,
    options: {
      method?: string
      body?: unknown
      operation: string
      cacheKey?: string
      ttlMs?: number
      allowCached?: boolean
      allowStale?: boolean
      text?: boolean
      maxOutputBytes?: number
    } = {
      operation: 'gitlab read',
    }
  ): Promise<unknown> {
    const ttlMs = options.ttlMs ?? cacheTtlMs
    const cacheKey = ttlMs > 0 ? options.cacheKey : undefined
    const allowCached = options.allowCached !== false
    const allowStale = options.allowStale !== false
    if (cacheKey && allowCached) {
      const hit = cache.get(cacheKey)
      if (hit && now() - hit.at < ttlMs) return hit.value
      const pending = inFlight.get(cacheKey)
      if (pending) return pending
    }
    const staleFallback = (): { ok: true; value: unknown } | { ok: false } => {
      if (cacheKey && allowStale) {
        const stale = cache.get(cacheKey)
        if (stale !== undefined) return { ok: true, value: stale.value }
      }
      return { ok: false }
    }
    const cooldownError = (): DevError | undefined => {
      const until = rateLimitedUntil.get(host)
      if (until === undefined) return undefined
      const remainingMs = until - now()
      if (remainingMs <= 0) {
        rateLimitedUntil.delete(host)
        return undefined
      }
      const remainingSec = Math.max(1, Math.ceil(remainingMs / 1000))
      return devError(
        'rate_limited',
        `GitLab rate limit is active; retry after ${remainingSec}s`,
        true
      )
    }
    const blockedBeforeQueue = cooldownError()
    if (blockedBeforeQueue) {
      const stale = staleFallback()
      if (stale.ok) return stale.value
      throw blockedBeforeQueue
    }
    const execute = async (): Promise<unknown> =>
      withHostSlot(host, async () => {
        const blockedAfterQueue = cooldownError()
        if (blockedAfterQueue) {
          const stale = staleFallback()
          if (stale.ok) return stale.value
          throw blockedAfterQueue
        }
        const args = ['api', path, '--hostname', host]
        if (options.method) args.push('--method', options.method)
        if (options.body !== undefined)
          args.push('--input', '-', '--header', 'Content-Type: application/json')
        const startedIn = epoch
        const result = await runGlab(args, {
          ...(options.body !== undefined ? { stdin: JSON.stringify(options.body) } : {}),
          maxOutputBytes: options.maxOutputBytes ?? READ_BUDGET,
        })
        if (result.exitCode !== 0) {
          const failure = classify(result, options.operation)
          if (failure.code === 'rate_limited') {
            const retryAfterSec = parseRetryAfterSeconds(result.stderr)
            rateLimitedUntil.set(host, now() + retryAfterSec * 1000)
          }
          if (STALEABLE.has(failure.code)) {
            const stale = staleFallback()
            if (stale.ok) return stale.value
          }
          throw failure
        }
        if (options.text) return result.stdout
        let parsed: unknown
        try {
          parsed = result.stdout.trim().length === 0 ? {} : JSON.parse(result.stdout)
        } catch {
          throw devError('corrupt_state', 'glab returned output that is not valid JSON')
        }
        if (cacheKey && !forgottenSince(cacheKey, startedIn))
          cache.set(cacheKey, { value: parsed, at: now() })
        return parsed
      })
    const promise = execute()
    if (cacheKey && allowCached) {
      inFlight.set(cacheKey, promise)
      try {
        return await promise
      } finally {
        if (inFlight.get(cacheKey) === promise) inFlight.delete(cacheKey)
      }
    }
    return promise
  }

  async function graphql(
    host: string,
    query: string,
    variables: Record<string, unknown>,
    operation: string,
    cacheOptions?: { cacheKey?: string; allowCached?: boolean; ttlMs?: number }
  ) {
    return graphqlData(
      await rest(host, 'graphql', {
        method: 'POST',
        body: { query, variables },
        operation,
        ...(cacheOptions?.cacheKey !== undefined ? { cacheKey: cacheOptions.cacheKey } : {}),
        ...(cacheOptions?.allowCached !== undefined
          ? { allowCached: cacheOptions.allowCached }
          : {}),
        ...(cacheOptions?.ttlMs !== undefined ? { ttlMs: cacheOptions.ttlMs } : {}),
      })
    )
  }

  /** A configured remote URL that names a trusted GitLab project, or undefined. */
  function asGitLab(rawUrl: string | undefined) {
    if (rawUrl === undefined || rawUrl.trim().length === 0) return undefined
    try {
      return parseGitLabRemote(rawUrl, trustedHosts)
    } catch {
      return undefined
    }
  }

  /**
   * The GitLab project a registered repository points at: its `origin` remote, else the remote
   * the repository was registered with, else any other configured remote on a trusted GitLab
   * host (a checkout whose remote is named `gitlab` or `upstream`). Local config only.
   */
  async function gitLabRemoteOf(record: {
    canonicalRoot: string
    remote?: string
  }): Promise<ParsedGitLabRemote | undefined> {
    const origin = await runGit(['config', '--get', 'remote.origin.url'], {
      cwd: record.canonicalRoot,
    }).catch(() => undefined)
    const fromOrigin = origin?.exitCode === 0 ? asGitLab(origin.stdout) : undefined
    if (fromOrigin) return fromOrigin
    const registered = asGitLab(record.remote)
    if (registered) return registered
    const listed = await runGit(['config', '--get-regexp', '^remote\\..*\\.url$'], {
      cwd: record.canonicalRoot,
    }).catch(() => undefined)
    if (listed?.exitCode !== 0) return undefined
    for (const line of listed.stdout.split('\n')) {
      const url = line.slice(line.indexOf(' ') + 1)
      const parsed = line.includes(' ') ? asGitLab(url) : undefined
      if (parsed) return parsed
    }
    return undefined
  }

  async function repoOf(
    command: DevCommand
  ): Promise<{ repoId: string; fullPath: string; host: string }> {
    requireScope(command)
    const body = command.body as { repoId?: unknown }
    const repoId = resourceOf(command, 'repository', body.repoId)
    const record = input.resolveRepo(repoId)
    if (!record) throw devError('not_found', 'repository is not registered on this runtime node')
    const parsed = await gitLabRemoteOf(record)
    if (!parsed)
      throw devError(
        'invalid_state',
        'the repository has no GitLab remote: add one with `git remote add origin <url>`'
      )
    hosts.set(parsed.fullPath, parsed.host)
    return { repoId, fullPath: parsed.fullPath, host: parsed.host }
  }

  /** The registered repository whose origin names this project, if any. */
  async function repoIdFor(fullPath: string): Promise<string> {
    const records = input.listRepos()
    const wanted = fullPath.toLowerCase()
    // A registered remote narrows the candidates without walking every
    // checkout's git config. The candidate's origin is still re-derived
    // before it answers, and any mismatch falls back to the full scan so a
    // changed or missing registered remote still finds the project.
    const candidates: Array<(typeof records)[number]> = []
    for (const record of records) {
      const registered = asGitLab(record.remote)
      if (registered && registered.fullPath.toLowerCase() === wanted) candidates.push(record)
    }
    const checked = new Set<(typeof records)[number]>()
    for (const record of candidates) {
      checked.add(record)
      const parsed = await gitLabRemoteOf(record)
      if (!parsed) continue
      hosts.set(parsed.fullPath, parsed.host)
      if (parsed.fullPath.toLowerCase() === wanted) return record.repoId
    }
    for (const record of records) {
      if (checked.has(record)) continue
      const parsed = await gitLabRemoteOf(record)
      if (!parsed) continue
      hosts.set(parsed.fullPath, parsed.host)
      if (parsed.fullPath.toLowerCase() === wanted) return record.repoId
    }
    return `remote:${fullPath}`.slice(0, 128)
  }

  function prOf(command: DevCommand): { pullRequestId: string; parts: Parts } {
    requireScope(command)
    const body = command.body as { pullRequestId?: unknown }
    const pullRequestId = resourceOf(command, 'pull_request', body.pullRequestId)
    const match = MR_ID_PATTERN.exec(pullRequestId)
    if (!match) throw devError('identity_mismatch', 'merge request id is malformed')
    return { pullRequestId, parts: { fullPath: match[1]!, iid: Number(match[2]) } }
  }

  async function settingsOf(fullPath: string): Promise<ProjectSettings> {
    return settingsFromProject(
      await rest(hostOf(fullPath), projectId(fullPath), {
        operation: 'project read',
        cacheKey: `project:${fullPath}`,
        ttlMs: ttlFor('metadata'),
      })
    )
  }

  async function readSummary(
    parts: Parts,
    withBehind: boolean,
    allowCached = false
  ): Promise<{ summary: GitHubPullRequestSummary; gid: string }> {
    const host = hostOf(parts.fullPath)
    const [data, settings, repoId] = await Promise.all([
      graphql(
        host,
        MR_QUERY,
        { path: parts.fullPath, iid: String(parts.iid) },
        'merge request read',
        {
          cacheKey: `mr:${parts.fullPath}!${parts.iid}:summary`,
          allowCached,
        }
      ),
      settingsOf(parts.fullPath),
      repoIdFor(parts.fullPath),
    ])
    const project = data.project
    const mr = project ? obj(project, 'project').mergeRequest : undefined
    if (!mr) throw devError('not_found', 'the merge request was not found')
    const summary = mapMergeRequest(mr, 'mergeRequest', {
      fullPath: parts.fullPath,
      repoId,
      settings,
      observedAt: iso(now()),
      withBody: true,
    })
    if (!summary) throw devError('invalid_state', 'the merge request has no diff head yet')
    if (!withBehind || summary.state !== 'open')
      return { summary, gid: str(obj(mr, 'mr').id, 'mr.id', 256) }
    try {
      const compare = obj(
        await rest(
          host,
          `${projectId(parts.fullPath)}/repository/compare?from=${summary.headSha}&to=${encodeURIComponent(summary.baseRef)}`,
          {
            operation: 'compare',
            cacheKey: `mr:${parts.fullPath}!${parts.iid}:compare:${summary.headSha}:${summary.baseRef}`,
            allowCached,
          }
        ),
        'compare'
      )
      const behindBy = arr(compare.commits ?? [], 'compare.commits').length
      return { summary: { ...summary, behindBy }, gid: str(obj(mr, 'mr').id, 'mr.id', 256) }
    } catch {
      return { summary, gid: str(obj(mr, 'mr').id, 'mr.id', 256) }
    }
  }

  async function readRest(parts: Parts): Promise<Record<string, unknown>> {
    return obj(
      await rest(
        hostOf(parts.fullPath),
        `${projectId(parts.fullPath)}/merge_requests/${parts.iid}`,
        { operation: 'merge request read' }
      ),
      'mergeRequest'
    )
  }

  function versionFor(key: string, updatedAt: string): number {
    const previous = versions.get(key)
    if (previous && previous.updatedAt === updatedAt) return previous.version
    const version = (previous?.version ?? 0) + 1
    versions.set(key, { updatedAt, version })
    return version
  }

  async function restPullRequest(
    parts: Parts,
    item: Record<string, unknown>,
    extra: Partial<GitHubPullRequest> = {}
  ): Promise<GitHubPullRequest> {
    const updatedAt = requiredIsoTimestamp(item.updated_at, 'mergeRequest.updated_at')
    const stateText = str(item.state, 'mergeRequest.state', 32)
    const refs = item.diff_refs ? obj(item.diff_refs, 'mergeRequest.diff_refs') : {}
    const namespace = parts.fullPath.slice(0, parts.fullPath.lastIndexOf('/'))
    const author = item.author
      ? optStr(obj(item.author, 'mergeRequest.author').username, 'author.username', 100)
      : undefined
    const description = optStr(item.description, 'mergeRequest.description', 16 * 1024 * 1024)
    return {
      id: `gl:${parts.fullPath}!${parts.iid}`,
      repoId: await repoIdFor(parts.fullPath),
      number: parts.iid,
      host: hostOf(parts.fullPath),
      owner: namespace,
      repo: parts.fullPath.slice(parts.fullPath.lastIndexOf('/') + 1),
      title: displayTitle(bounded(item.title, 'mergeRequest.title', 1024)),
      ...(description ? { body: cleanText(description, BODY_MAX).text } : {}),
      state: stateText === 'merged' ? 'merged' : stateText === 'opened' ? 'open' : 'closed',
      draft: item.draft === true || item.work_in_progress === true,
      headRef: str(item.source_branch, 'mergeRequest.source_branch', 512),
      headSha: gitSha(item.sha, 'mergeRequest.sha'),
      baseRef: str(item.target_branch, 'mergeRequest.target_branch', 512),
      baseSha:
        typeof refs.base_sha === 'string'
          ? gitSha(refs.base_sha, 'diff_refs.base_sha')
          : gitSha(item.sha, 'mergeRequest.sha'),
      ...(author ? { authorLogin: author } : {}),
      url: str(item.web_url, 'mergeRequest.web_url', 512),
      mergeable:
        item.has_conflicts === true
          ? 'conflicting'
          : item.detailed_merge_status === 'mergeable'
            ? 'mergeable'
            : 'unknown',
      labels: arr(item.labels ?? [], 'mergeRequest.labels').map((label, index) =>
        str(label, `labels[${index}]`, 256)
      ),
      version: versionFor(`mr:${parts.fullPath}!${parts.iid}`, updatedAt),
      updatedAt,
      observedAt: iso(now()),
      ...extra,
    }
  }

  function livePlan<K extends Plan['kind']>(
    planId: unknown,
    kind: K,
    digest: unknown
  ): Extract<Plan, { kind: K }> {
    const entry = plans.get(String(planId))
    if (!entry || entry.expiresAt <= now() || entry.kind !== kind)
      throw devError('plan_stale', 'the plan is unknown, expired, or does not match this operation')
    if (String(digest) !== entry.digest)
      throw devError('plan_stale', 'the plan digest does not match the issued plan')
    return entry as Extract<Plan, { kind: K }>
  }

  function issuePlan(
    entry: Plan,
    operation: DevOperation,
    facts: Record<string, string>,
    stepKind: string,
    blockers: readonly DevError[]
  ): MutationPlan {
    const id = randomUUID()
    plans.set(id, entry)
    return {
      id,
      operation,
      scope: input.scope,
      resource: { kind: 'pull_request', id: entry.pullRequestId, generation: 0 },
      factVersions: facts,
      steps: [{ id: entry.kind, kind: stepKind, targetId: entry.pullRequestId, dependsOn: [] }],
      blockers: blockers.map((item) => ({ code: item.code, message: item.message })),
      requiredApprovalIds: [],
      digest: entry.digest,
      expiresAt: iso(entry.expiresAt),
    }
  }

  function bindCommit(command: DevCommand, entry: Plan): Parts {
    if (resourceOf(command, 'pull_request', entry.pullRequestId) !== entry.pullRequestId)
      throw devError('identity_mismatch', 'the plan is bound to another merge request')
    const match = MR_ID_PATTERN.exec(entry.pullRequestId)!
    return { fullPath: match[1]!, iid: Number(match[2]) }
  }

  async function userIds(host: string, logins: readonly string[]): Promise<number[]> {
    const ids: number[] = []
    for (const login of logins) {
      if (login.includes('/'))
        throw devError(
          'unsupported_capability',
          'GitLab merge requests take people, not teams, as reviewers'
        )
      if (!LOGIN_PATTERN.test(login))
        throw devError('identity_mismatch', `${login.slice(0, 64)} is not a GitLab username`)
      const found = arr(
        await rest(host, `users?username=${encodeURIComponent(login)}`, {
          operation: 'user lookup',
        }),
        'users'
      )
      if (found.length === 0) throw devError('not_found', `no GitLab user ${login}`)
      ids.push(num(obj(found[0], 'users[0]').id, 'users[0].id'))
    }
    return ids
  }

  /** The merge request's own diff of each path, following pages until every one is found. A path
   *  it does not hold is absent, and GitLab then judges the comment as it was asked for. */
  async function diffsOf(
    parts: Parts,
    paths: ReadonlySet<string>
  ): Promise<ReadonlyMap<string, { oldPath: string; patch: string }>> {
    const found = new Map<string, { oldPath: string; patch: string }>()
    for (let page = 1; page <= 30 && found.size < paths.size; page += 1) {
      const rows = arr(
        await rest(
          hostOf(parts.fullPath),
          `${projectId(parts.fullPath)}/merge_requests/${parts.iid}/diffs?per_page=100&page=${page}`,
          { operation: 'diff listing', maxOutputBytes: LOG_READ_BUDGET }
        ),
        'diffs'
      )
      for (const [index, entry] of rows.entries()) {
        const item = obj(entry, `diffs[${index}]`)
        const path = str(item.new_path, `diffs[${index}].new_path`, 1024)
        if (!paths.has(path)) continue
        found.set(path, {
          oldPath: str(item.old_path, `diffs[${index}].old_path`, 1024),
          patch: optStr(item.diff, `diffs[${index}].diff`, 16 * 1024 * 1024) ?? '',
        })
      }
      if (rows.length < 100) break
    }
    return found
  }

  /** One discussion with every note in it, in the GraphQL shape the mapper reads. */
  async function wholeDiscussion(parts: Parts, discussionId: string) {
    const payload = obj(
      await rest(
        hostOf(parts.fullPath),
        `${projectId(parts.fullPath)}/merge_requests/${parts.iid}/discussions/${discussionId}`,
        {
          operation: 'discussion read',
        }
      ),
      'discussion'
    )
    const notes = arr(payload.notes ?? [], 'discussion.notes').map((entry, index) => {
      const note = obj(entry, `discussion.notes[${index}]`)
      const position = note.position ? obj(note.position, 'position') : undefined
      return {
        id: String(note.id),
        body: note.body,
        system: note.system === true,
        createdAt: note.created_at,
        author: note.author
          ? {
              username: obj(note.author, 'author').username,
              name: obj(note.author, 'author').name,
              bot: obj(note.author, 'author').bot,
            }
          : null,
        position: position
          ? {
              newPath: position.new_path,
              oldPath: position.old_path,
              newLine: position.new_line,
              oldLine: position.old_line,
              diffRefs: { headSha: position.head_sha },
            }
          : null,
      }
    })
    const resolved =
      notes.length > 0 &&
      arr(payload.notes, 'notes').every((entry) => {
        const note = obj(entry, 'note')
        return note.resolvable !== true || note.resolved === true
      })
    return { id: String(payload.id), resolved, resolvable: true, notes: { nodes: notes } }
  }

  async function threadOf(
    parts: Parts,
    discussionId: string
  ): Promise<Extract<GitHubTimelineItem, { kind: 'thread' }>> {
    const discussion = await wholeDiscussion(parts, discussionId)
    const current = await readRest(parts).catch(() => undefined)
    const mapped = mapDiscussions(
      [discussion],
      typeof current?.sha === 'string' ? current.sha : undefined
    )
    const thread = mapped.find((item) => item.kind === 'thread')
    if (!thread || thread.kind !== 'thread')
      throw devError('not_found', 'the discussion is not a diff thread')
    return thread
  }

  // ── Handlers ──────────────────────────────────────────────────────────────

  const handlers: Partial<Record<DevOperation, (command: DevCommand) => unknown>> = {
    'dev.gitlab.account': async (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.gitlab.account'].request(command.body)
      const host = input.listRepos().length > 0 ? DEFAULT_HOST : DEFAULT_HOST
      const cacheKey = `account:${host}`
      const before = cache.get(cacheKey)?.value
      let payload: unknown
      try {
        payload = await rest(host, 'user', {
          operation: 'account read',
          cacheKey,
          ttlMs: ttlFor('metadata'),
          // The person's own check: glab may have signed in, out or over since the last read.
          allowCached: body.refresh !== true,
        })
      } catch (error) {
        if ((error as DevError).code === 'unauthenticated') cache.clear()
        throw error
      }
      const user = obj(payload, 'user')
      // Another account: nothing read for the previous one may answer for it.
      if (before !== undefined && obj(before, 'user').username !== user.username)
        for (const key of cache.keys()) if (key !== cacheKey) cache.delete(key)
      const name = optStr(user.name, 'user.name', 256)
      const profileUrl = optStr(user.web_url, 'user.web_url', 512)
      const avatar = avatarUrl(user.avatar_url, host)
      return {
        provider: 'gitlab',
        host,
        login: str(user.username, 'user.username', 100),
        ...(name ? { name } : {}),
        ...(profileUrl ? { profileUrl } : {}),
        ...(avatar ? { avatarUrl: avatar } : {}),
        observedAt: iso(now()),
      } satisfies GitHubAccount
    },

    // The authenticated account's projects: the project picker's "GitLab"
    // source, mirroring `dev.github.repositories`. Membership projects (owned,
    // group and shared) on gitlab.com, most recently active first, in at most
    // REPOSITORIES_PAGE_MAX-sized pages. No user text reaches argv.
    'dev.gitlab.repositories': async (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.gitlab.repositories'].request(command.body)
      const limit = Math.max(1, Math.min(Number(body.limit ?? 200), 200))
      const entries: unknown[] = []
      const perPage = Math.min(REPOSITORIES_PAGE_MAX, limit)
      for (let page = 1; entries.length < limit; page += 1) {
        const items = arr(
          await rest(
            DEFAULT_HOST,
            `projects?membership=true&order_by=last_activity_at&sort=desc&per_page=${perPage}&page=${page}`,
            {
              operation: 'project list',
              cacheKey: `repositories:${DEFAULT_HOST}:${perPage}:${page}`,
              ttlMs: ttlFor('list'),
            }
          ),
          'projects'
        )
        entries.push(...items)
        if (items.length < perPage) break
      }
      return entries.slice(0, limit).map((entry): GitHubRepositorySummary => {
        const item = obj(entry, 'project')
        return {
          nameWithOwner: str(item.path_with_namespace, 'project.path_with_namespace', 201),
          url: str(item.web_url, 'project.web_url', 512),
          visibility: literal(
            String(item.visibility ?? ''),
            ['public', 'private', 'internal'] as const,
            'project.visibility'
          ),
          updatedAt: requiredIsoTimestamp(item.last_activity_at, 'project.last_activity_at'),
          isFork: item.forked_from_project !== undefined && item.forked_from_project !== null,
          // Listed too, so a checkout of an archived project is known as one (Source control
          // shows it below its group's line) rather than as a repository the account lost.
          ...(item.archived === true ? { archived: true } : {}),
          observedAt: iso(now()),
        }
      })
    },

    'dev.gitlab.repository': async (command) => {
      const body = devOperationDecoders['dev.gitlab.repository'].request(command.body)
      const { repoId, fullPath, host } = await repoOf(command)
      if (body.refresh === true) {
        forgetProjectReads(fullPath)
        forgetSummaries(fullPath)
      }
      const project = obj(
        await rest(host, projectId(fullPath), {
          operation: 'project read',
          cacheKey: `project:${fullPath}`,
          ttlMs: ttlFor('metadata'),
        }),
        'project'
      )
      const defaultBranch = optStr(project.default_branch, 'project.default_branch', 256) ?? 'main'
      let defaultBranchHead: GitHubRepository['defaultBranchHead']
      try {
        const branch = obj(
          await rest(
            host,
            `${projectId(fullPath)}/repository/branches/${encodeURIComponent(defaultBranch)}`,
            {
              operation: 'branch read',
              cacheKey: `branch:${fullPath}:${defaultBranch}`,
              ttlMs: ttlFor('list'),
            }
          ),
          'branch'
        )
        const data = await graphql(
          host,
          REF_PIPELINE_QUERY,
          { path: fullPath, ref: defaultBranch },
          'pipeline read',
          { cacheKey: `refPipeline:${fullPath}:${defaultBranch}`, ttlMs: ttlFor('list') }
        )
        const pipeline = nodes(obj(data.project, 'project').pipelines, 'pipelines')[0]
        defaultBranchHead = {
          sha: gitSha(obj(branch.commit, 'branch.commit').id, 'branch.commit.id'),
          checks: pipeline ? pipelineState(obj(pipeline, 'pipeline').status) : 'none',
        }
      } catch {
        defaultBranchHead = undefined
      }
      const pathWithNamespace = str(
        project.path_with_namespace,
        'project.path_with_namespace',
        1024
      )
      return {
        repoId,
        provider: 'gitlab',
        host,
        owner: pathWithNamespace.slice(0, pathWithNamespace.lastIndexOf('/')).slice(0, 100),
        name: str(project.path, 'project.path', 100),
        fullName: pathWithNamespace.slice(0, 201),
        defaultBranch,
        url: str(project.web_url, 'project.web_url', 512),
        visibility: project.visibility === 'public' ? 'public' : 'private',
        fork: project.forked_from_project !== undefined && project.forked_from_project !== null,
        freshness: 'fresh',
        observedAt: iso(now()),
        ...(defaultBranchHead ? { defaultBranchHead } : {}),
      } satisfies GitHubRepository
    },

    'dev.gitlab.pullRequestSummaries': async (command) => {
      const body = devOperationDecoders['dev.gitlab.pullRequestSummaries'].request(command.body)
      const { repoId, fullPath, host } = await repoOf(command)
      const stateMap: Record<string, string> = {
        open: 'opened',
        merged: 'merged',
        closed: 'closed',
      }
      const after =
        body.cursor === undefined
          ? null
          : Buffer.from(String(body.cursor), 'base64url').toString('utf8')
      const state = stateMap[String(body.state ?? 'open')]
      const first = Number(body.limit ?? 25)
      const [data, settings] = await Promise.all([
        graphql(
          host,
          MR_LIST_QUERY,
          {
            path: fullPath,
            state,
            first,
            after,
          },
          'merge request listing',
          {
            cacheKey: `summaries:${fullPath}:${state}:${first}:${after ?? ''}`,
            ttlMs: ttlFor('list'),
          }
        ),
        settingsOf(fullPath),
      ])
      const connection = obj(obj(data.project, 'project').mergeRequests, 'mergeRequests')
      const observedAt = iso(now())
      const items = nodes(connection, 'mergeRequests').flatMap((node, index) => {
        const mapped = mapMergeRequest(node, `mergeRequests[${index}]`, {
          fullPath,
          repoId,
          settings,
          observedAt,
          withBody: false,
        })
        return mapped ? [mapped] : []
      })
      const pageInfo = obj(connection.pageInfo, 'pageInfo')
      const end = optStr(pageInfo.endCursor, 'endCursor', 512)
      return {
        items,
        ...(pageInfo.hasNextPage === true && end ? { nextCursor: encodeCursor(end) } : {}),
        observedAt,
      } satisfies DevRuntimePage<GitHubPullRequestSummary>
    },

    'dev.gitlab.pullRequestSummary': async (command) => {
      const body = devOperationDecoders['dev.gitlab.pullRequestSummary'].request(command.body)
      const { parts } = prOf(command)
      return (await readSummary(parts, true, body.refresh !== true)).summary
    },

    'dev.gitlab.pullRequest': async (command) => {
      devOperationDecoders['dev.gitlab.pullRequest'].request(command.body)
      const { parts } = prOf(command)
      return restPullRequest(parts, await readRest(parts))
    },

    'dev.gitlab.timeline': async (command) => {
      const body = devOperationDecoders['dev.gitlab.timeline'].request(command.body)
      const { parts } = prOf(command)
      const limit = Number(body.limit ?? 100)
      const start =
        body.cursor === undefined
          ? 0
          : Number(Buffer.from(String(body.cursor), 'base64url').toString('utf8'))
      if (!Number.isSafeInteger(start) || start < 0)
        throw devError('not_found', 'unknown listing cursor')
      // The items are merged and sorted here, so every page is a slice of the whole. The first
      // page reads GitLab afresh; the pages after it slice what that read left.
      const cached = (key: string) => ({
        cacheKey: `mr:${parts.fullPath}!${parts.iid}:timeline:${key}`,
        allowCached: start > 0,
      })
      const host = hostOf(parts.fullPath)
      const discussions: unknown[] = []
      let discussionHead: string | undefined
      let after: string | null = null
      // Oldest first: stopping early would leave out the newest.
      for (let page = 0; page < 100; page += 1) {
        const data = await graphql(
          host,
          DISCUSSIONS_QUERY,
          { path: parts.fullPath, iid: String(parts.iid), after },
          'discussion listing',
          cached(after ?? '')
        )
        const discussed = obj(obj(data.project, 'project').mergeRequest, 'mergeRequest')
        discussionHead = optStr(discussed.diffHeadSha, 'diffHeadSha', 64)
        const connection = obj(discussed.discussions, 'discussions')
        for (const node of nodes(connection, 'discussions')) {
          const discussion = obj(node, 'discussion')
          const notes = obj(discussion.notes ?? {}, 'discussion.notes')
          // A page holds a discussion's oldest 100 notes.
          discussions.push(
            obj(notes.pageInfo ?? {}, 'notes.pageInfo').hasNextPage === true
              ? {
                  ...discussion,
                  notes: (await wholeDiscussion(parts, gidTail(discussion.id, 'discussion.id')))
                    .notes,
                }
              : discussion
          )
        }
        const pageInfo = obj(connection.pageInfo, 'pageInfo')
        if (pageInfo.hasNextPage !== true) break
        after = str(pageInfo.endCursor, 'endCursor', 512)
      }
      const items = mapDiscussions(discussions, discussionHead)
      const commits = await graphql(
        host,
        COMMITS_QUERY,
        { path: parts.fullPath, iid: String(parts.iid), first: 100, after: null },
        'commit listing',
        cached('commits')
      )
      const mr = obj(obj(commits.project, 'project').mergeRequest, 'mergeRequest')
      const head = optStr(mr.diffHeadSha, 'diffHeadSha', 64)
      const headState = pipelineState(
        mr.headPipeline ? obj(mr.headPipeline, 'headPipeline').status : undefined
      )
      for (const [index, node] of nodes(mr.commits, 'commits').entries()) {
        const commit = obj(node, `commits[${index}]`)
        const sha = gitSha(commit.sha, `commits[${index}].sha`)
        const login = commit.author
          ? optStr(obj(commit.author, 'author').username, 'author.username', 100)
          : undefined
        const authorName = optStr(commit.authorName, 'authorName', 256)
        items.push({
          kind: 'commit',
          id: sha,
          sha,
          headline: bounded(commit.title, `commits[${index}].title`, 1024),
          ...(login ? { authorLogin: login } : {}),
          ...(authorName ? { authorName } : {}),
          checks: sha === head ? headState : 'none',
          createdAt: requiredIsoTimestamp(commit.authoredDate, `commits[${index}].authoredDate`),
        })
      }
      items.sort((left, right) => left.createdAt.localeCompare(right.createdAt))
      const page = items.slice(start, start + limit)
      return {
        items: page,
        ...(start + page.length < items.length
          ? { nextCursor: encodeCursor(String(start + page.length)) }
          : {}),
        observedAt: iso(now()),
      } satisfies DevRuntimePage<GitHubTimelineItem>
    },

    'dev.gitlab.commits': async (command) => {
      const body = devOperationDecoders['dev.gitlab.commits'].request(command.body)
      const { parts } = prOf(command)
      const after =
        body.cursor === undefined
          ? null
          : Buffer.from(String(body.cursor), 'base64url').toString('utf8')
      const data = await graphql(
        hostOf(parts.fullPath),
        COMMITS_QUERY,
        { path: parts.fullPath, iid: String(parts.iid), first: Number(body.limit ?? 100), after },
        'commit listing'
      )
      const mr = obj(obj(data.project, 'project').mergeRequest, 'mergeRequest')
      const head = optStr(mr.diffHeadSha, 'diffHeadSha', 64)
      const headState = pipelineState(
        mr.headPipeline ? obj(mr.headPipeline, 'headPipeline').status : undefined
      )
      const connection = obj(mr.commits, 'commits')
      const items = nodes(connection, 'commits').map((node, index): GitHubCommitSummary => {
        const commit = obj(node, `commits[${index}]`)
        const sha = gitSha(commit.sha, `commits[${index}].sha`)
        const login = commit.author
          ? optStr(obj(commit.author, 'author').username, 'author.username', 100)
          : undefined
        const authorName = optStr(commit.authorName, 'authorName', 256)
        return {
          sha,
          headline: bounded(commit.title, `commits[${index}].title`, 1024),
          ...(login ? { authorLogin: login } : {}),
          ...(authorName ? { authorName } : {}),
          committedAt: requiredIsoTimestamp(commit.authoredDate, `commits[${index}].authoredDate`),
          checks: sha === head ? headState : 'none',
        }
      })
      // GitLab lists newest first; the contract is oldest first like GitHub.
      items.reverse()
      const pageInfo = obj(connection.pageInfo, 'pageInfo')
      const end = optStr(pageInfo.endCursor, 'endCursor', 512)
      return {
        items,
        ...(pageInfo.hasNextPage === true && end ? { nextCursor: encodeCursor(end) } : {}),
        observedAt: iso(now()),
      }
    },

    'dev.gitlab.files': async (command) => {
      const body = devOperationDecoders['dev.gitlab.files'].request(command.body)
      const { parts } = prOf(command)
      const limit = Number(body.limit ?? 100)
      const start =
        body.cursor === undefined
          ? 0
          : Number(Buffer.from(String(body.cursor), 'base64url').toString('utf8'))
      if (!Number.isSafeInteger(start) || start < 0 || start % limit !== 0)
        throw devError('not_found', 'unknown listing cursor')
      const payload = await rest(
        hostOf(parts.fullPath),
        `${projectId(parts.fullPath)}/merge_requests/${parts.iid}/diffs?per_page=${limit}&page=${start / limit + 1}`,
        { operation: 'diff listing', maxOutputBytes: LOG_READ_BUDGET }
      )
      const items = arr(payload, 'diffs').map((entry, index) => mapDiff(entry, `diffs[${index}]`))
      return {
        items,
        ...(items.length === limit ? { nextCursor: encodeCursor(String(start + limit)) } : {}),
        observedAt: iso(now()),
      }
    },

    'dev.gitlab.checks': async (command) => {
      const body = devOperationDecoders['dev.gitlab.checks'].request(command.body)
      const { parts } = prOf(command)
      const host = hostOf(parts.fullPath)
      const first = Number(body.limit ?? 100)
      const after =
        body.cursor === undefined
          ? null
          : Buffer.from(String(body.cursor), 'base64url').toString('utf8')
      // The merge request's head pipeline is the one GitLab gates merging
      // on; other pipelines for the same commit (branch pipelines, child
      // pipelines) are only the answer for an older commit.
      const head = await graphql(
        host,
        HEAD_JOBS_QUERY,
        { path: parts.fullPath, iid: String(parts.iid), first, after },
        'pipeline read',
        { cacheKey: `checks:${parts.fullPath}!${parts.iid}:head:${first}:${after ?? ''}` }
      )
      const mr = obj(obj(head.project, 'project').mergeRequest, 'mergeRequest')
      let jobsOwner: unknown = mr.headPipeline
      if (body.sha !== undefined && String(body.sha) !== mr.diffHeadSha) {
        const data = await graphql(
          host,
          SHA_JOBS_QUERY,
          { path: parts.fullPath, sha: String(body.sha), first, after },
          'pipeline read',
          {
            cacheKey: `checks:${parts.fullPath}!${parts.iid}:sha:${String(body.sha)}:${first}:${after ?? ''}`,
          }
        )
        jobsOwner = nodes(obj(data.project, 'project').pipelines, 'pipelines')[0]
      }
      const jobs = jobsOwner ? obj(jobsOwner, 'pipeline').jobs : undefined
      const pageInfo = jobs ? obj(obj(jobs, 'jobs').pageInfo ?? {}, 'pageInfo') : {}
      const end = optStr(pageInfo.endCursor, 'endCursor', 512)
      return {
        items: nodes(jobs, 'jobs').map((job, index) => mapJob(job, `jobs[${index}]`)),
        ...(pageInfo.hasNextPage === true && end ? { nextCursor: encodeCursor(end) } : {}),
        observedAt: iso(now()),
      } satisfies DevRuntimePage<GitHubCheck>
    },

    'dev.gitlab.checkLog': async (command) => {
      const body = devOperationDecoders['dev.gitlab.checkLog'].request(command.body)
      const { parts } = prOf(command)
      const checkId = String(body.checkId)
      if (!/^\d{1,20}$/.test(checkId)) throw devError('identity_mismatch', 'check id is malformed')
      const raw = String(
        await rest(hostOf(parts.fullPath), `${projectId(parts.fullPath)}/jobs/${checkId}/trace`, {
          operation: 'job log read',
          text: true,
          maxOutputBytes: LOG_READ_BUDGET,
        })
      )
      const tail = raw.length > LOG_TAIL_MAX ? raw.slice(raw.length - LOG_TAIL_MAX) : raw
      // GitLab section markers (`section_start:…:name\r\x1b[0K`) strip with the escapes.
      const cleaned = cleanText(
        tail.replace(/section_(?:start|end):\d+:[A-Za-z0-9_.-]+(?:\[[^\]]*\])?\r?/g, ''),
        LOG_TAIL_MAX
      )
      return {
        checkId,
        text: cleaned.text,
        truncated: raw.length > LOG_TAIL_MAX || cleaned.truncated,
        observedAt: iso(now()),
      } satisfies GitHubCheckLog
    },

    'dev.gitlab.labels': async (command) => {
      const body = devOperationDecoders['dev.gitlab.labels'].request(command.body)
      const { fullPath, host } = await repoOf(command)
      const after =
        body.cursor === undefined
          ? null
          : Buffer.from(String(body.cursor), 'base64url').toString('utf8')
      const data = await graphql(host, LABELS_QUERY, { path: fullPath, after }, 'label listing', {
        cacheKey: `labels:${fullPath}:${after ?? ''}`,
        ttlMs: ttlFor('list'),
      })
      const connection = obj(obj(data.project, 'project').labels, 'labels')
      const items = nodes(connection, 'labels').map((entry, index): GitHubLabel => {
        const label = obj(entry, `labels[${index}]`)
        const color = optStr(label.color, `labels[${index}].color`, 32)
          ?.replace(/^#/, '')
          .toLowerCase()
        const description = optStr(label.description, `labels[${index}].description`, 4096)
        return {
          name: str(label.title, `labels[${index}].title`, 256),
          ...(color && /^[0-9a-f]{6}$/.test(color) ? { color } : {}),
          ...(description ? { description: cleanText(description, 1024).text } : {}),
        }
      })
      const pageInfo = obj(connection.pageInfo ?? {}, 'pageInfo')
      const end = optStr(pageInfo.endCursor, 'endCursor', 512)
      return {
        items,
        ...(pageInfo.hasNextPage === true && end ? { nextCursor: encodeCursor(end) } : {}),
        observedAt: iso(now()),
      } satisfies DevRuntimePage<GitHubLabel>
    },

    'dev.gitlab.assignableUsers': async (command) => {
      const body = devOperationDecoders['dev.gitlab.assignableUsers'].request(command.body)
      const { fullPath, host } = await repoOf(command)
      const query = String(body.query ?? '')
      const first = Number(body.limit ?? 50)
      const data = await graphql(
        host,
        MEMBERS_QUERY,
        { path: fullPath, search: query || null, first },
        'member listing',
        { cacheKey: `members:${fullPath}:${query}:${first}`, ttlMs: ttlFor('list') }
      )
      const items = nodes(obj(data.project, 'project').projectMembers, 'projectMembers').flatMap(
        (entry, index) => {
          const member = obj(entry, `projectMembers[${index}]`)
          const actor = member.user
            ? actorOf(member.user, `projectMembers[${index}].user`)
            : undefined
          return actor ? [{ ...actor, kind: 'user' as const }] : []
        }
      )
      return { items, observedAt: iso(now()) } satisfies DevRuntimePage<GitHubActor>
    },

    'dev.gitlab.branches': async (command) => {
      const body = devOperationDecoders['dev.gitlab.branches'].request(command.body)
      const { fullPath, host } = await repoOf(command)
      const limit = Number(body.limit ?? 100)
      const start =
        body.cursor === undefined
          ? 0
          : Number(Buffer.from(String(body.cursor), 'base64url').toString('utf8'))
      if (!Number.isSafeInteger(start) || start < 0 || start % limit !== 0)
        throw devError('not_found', 'unknown listing cursor')
      const payload = await rest(
        host,
        `${projectId(fullPath)}/repository/branches?per_page=${limit}&page=${start / limit + 1}`,
        {
          operation: 'branch listing',
          cacheKey: `branches:${fullPath}:${limit}:${start}`,
          ttlMs: ttlFor('list'),
        }
      )
      const items = arr(payload, 'branches').map((entry, index): GitHubBranch => {
        const branch = obj(entry, `branches[${index}]`)
        return {
          name: str(branch.name, `branches[${index}].name`, 255),
          sha: gitSha(
            obj(branch.commit, `branches[${index}].commit`).id,
            `branches[${index}].commit.id`
          ),
          protected: branch.protected === true,
        }
      })
      return {
        items,
        ...(items.length === limit ? { nextCursor: encodeCursor(String(start + limit)) } : {}),
        observedAt: iso(now()),
      }
    },

    'dev.gitlab.compare': async (command) => {
      const body = devOperationDecoders['dev.gitlab.compare'].request(command.body)
      const { fullPath, host } = await repoOf(command)
      const baseRef = String(body.baseRef)
      const headRef = String(body.headRef)
      if (!isBranchName(baseRef) || !isBranchName(headRef))
        throw devError('identity_mismatch', 'base and head must be simple branch names')
      const forward = obj(
        await rest(
          host,
          `${projectId(fullPath)}/repository/compare?from=${encodeURIComponent(baseRef)}&to=${encodeURIComponent(headRef)}&straight=false`,
          {
            operation: 'compare',
            maxOutputBytes: LOG_READ_BUDGET,
          }
        ),
        'compare'
      )
      const backward = obj(
        await rest(
          host,
          `${projectId(fullPath)}/repository/compare?from=${encodeURIComponent(headRef)}&to=${encodeURIComponent(baseRef)}&straight=false`,
          {
            operation: 'compare',
            maxOutputBytes: LOG_READ_BUDGET,
          }
        ),
        'compare'
      )
      const diffs = arr(forward.diffs ?? [], 'compare.diffs')
      let additions = 0
      let deletions = 0
      for (const [index, entry] of diffs.entries()) {
        const counts = patchCounts(
          optStr(obj(entry, `diffs[${index}]`).diff, `diffs[${index}].diff`, 16 * 1024 * 1024) ?? ''
        )
        additions += counts.additions
        deletions += counts.deletions
      }
      const aheadBy = arr(forward.commits ?? [], 'compare.commits').length
      const behindBy = arr(backward.commits ?? [], 'compare.commits').length
      return {
        baseRef,
        headRef,
        status:
          aheadBy === 0 && behindBy === 0
            ? 'identical'
            : behindBy === 0
              ? 'ahead'
              : aheadBy === 0
                ? 'behind'
                : 'diverged',
        aheadBy,
        behindBy,
        commitCount: aheadBy,
        changedFiles: diffs.length,
        additions,
        deletions,
        observedAt: iso(now()),
      } satisfies GitHubCompare
    },

    // ── Writes ──────────────────────────────────────────────────────────────

    'dev.gitlab.comment': async (command) => {
      const body = devOperationDecoders['dev.gitlab.comment'].request(command.body)
      const { parts } = prOf(command)
      const note = obj(
        await rest(
          hostOf(parts.fullPath),
          `${projectId(parts.fullPath)}/merge_requests/${parts.iid}/notes`,
          {
            method: 'POST',
            body: { body: String(body.body).slice(0, BODY_MAX) },
            operation: 'comment',
          }
        ),
        'note'
      )
      forgetMergeRequest(parts)
      const author = note.author ? obj(note.author, 'note.author') : undefined
      return {
        kind: 'comment',
        id: String(num(note.id, 'note.id')),
        ...(author
          ? {
              author: {
                login: str(author.username, 'author.username', 255),
                kind: author.bot === true ? 'bot' : 'user',
              },
            }
          : {}),
        body: bounded(note.body, 'note.body', BODY_MAX),
        createdAt: requiredIsoTimestamp(note.created_at, 'note.created_at'),
      } satisfies GitHubTimelineItem
    },

    'dev.gitlab.threadReply': async (command) => {
      const body = devOperationDecoders['dev.gitlab.threadReply'].request(command.body)
      const { parts } = prOf(command)
      const threadId = String(body.threadId)
      if (!/^[0-9a-f]{8,64}$/.test(threadId))
        throw devError('identity_mismatch', 'discussion id is malformed')
      // The discussion endpoint is scoped to this merge request: a thread
      // from another one answers not_found before anything is written.
      await threadOf(parts, threadId)
      await rest(
        hostOf(parts.fullPath),
        `${projectId(parts.fullPath)}/merge_requests/${parts.iid}/discussions/${threadId}/notes`,
        {
          method: 'POST',
          body: { body: String(body.body).slice(0, BODY_MAX) },
          operation: 'thread reply',
        }
      )
      forgetMergeRequest(parts)
      return threadOf(parts, threadId)
    },

    'dev.gitlab.threadResolve': async (command) => {
      const body = devOperationDecoders['dev.gitlab.threadResolve'].request(command.body)
      const { parts } = prOf(command)
      const threadId = String(body.threadId)
      if (!/^[0-9a-f]{8,64}$/.test(threadId))
        throw devError('identity_mismatch', 'discussion id is malformed')
      await threadOf(parts, threadId)
      await rest(
        hostOf(parts.fullPath),
        `${projectId(parts.fullPath)}/merge_requests/${parts.iid}/discussions/${threadId}?resolved=${body.resolved === true}`,
        { method: 'PUT', operation: 'thread resolve' }
      )
      forgetMergeRequest(parts)
      return threadOf(parts, threadId)
    },

    'dev.gitlab.metadataUpdate': async (command) => {
      const body = devOperationDecoders['dev.gitlab.metadataUpdate'].request(command.body)
      const { parts } = prOf(command)
      const host = hostOf(parts.fullPath)
      type Delta = { add: readonly string[]; remove: readonly string[] }
      const reviewers = body.reviewers as Delta | undefined
      const assignees = body.assignees as Delta | undefined
      const labels = body.labels as Delta | undefined
      if (!reviewers && !assignees && !labels)
        throw devError('invalid_state', 'the update carries no changes')
      const current = await readRest(parts)
      const update: Record<string, unknown> = {}
      if (reviewers) {
        const add = await userIds(host, reviewers.add)
        const remove = new Set(await userIds(host, reviewers.remove))
        update.reviewer_ids = [
          ...new Set([...idsOf(current.reviewers, 'reviewers'), ...add]),
        ].filter((id) => !remove.has(id))
      }
      if (assignees) {
        const add = await userIds(host, assignees.add)
        const remove = new Set(await userIds(host, assignees.remove))
        update.assignee_ids = [
          ...new Set([...idsOf(current.assignees, 'assignees'), ...add]),
        ].filter((id) => !remove.has(id))
      }
      if (labels?.add.length) update.add_labels = labels.add.join(',')
      if (labels?.remove.length) update.remove_labels = labels.remove.join(',')
      await rest(host, `${projectId(parts.fullPath)}/merge_requests/${parts.iid}`, {
        method: 'PUT',
        body: update,
        operation: 'merge request update',
      })
      forgetMergeRequest(parts)
      return (await readSummary(parts, true)).summary
    },

    'dev.gitlab.submitReview': async (command) => {
      const body = devOperationDecoders['dev.gitlab.submitReview'].request(command.body)
      const { parts } = prOf(command)
      const host = hostOf(parts.fullPath)
      const verdict = String(body.verdict)
      const text = String(body.body)
      const comments = (body.comments ?? []) as readonly {
        path: string
        line: number
        side: 'left' | 'right'
        body: string
      }[]
      if (verdict === 'request_changes')
        throw devError(
          'unsupported_capability',
          'GitLab has no request-changes review verdict in this contract; comment instead'
        )
      if (verdict === 'comment' && text.trim().length === 0 && comments.length === 0)
        throw devError('invalid_state', 'a comment review needs a summary or inline comments')
      const current = await readRest(parts)
      if (str(current.state, 'state', 32) !== 'opened')
        throw devError('invalid_state', 'the merge request is not open')
      if (gitSha(current.sha, 'sha') !== String(body.expectedHeadSha))
        throw devError('stale_version', 'the merge request head moved on since you read the diff')
      const refs = obj(current.diff_refs, 'diff_refs')
      const base = `${projectId(parts.fullPath)}/merge_requests/${parts.iid}`
      const diffs = await diffsOf(parts, new Set(comments.map((comment) => comment.path))).catch(
        () => new Map<string, never>()
      )
      // Read before anything is posted: failing after it would invite a second, doubled submit.
      const user = obj(
        await rest(host, 'user', {
          operation: 'account read',
          cacheKey: `account:${host}`,
          ttlMs: ttlFor('metadata'),
        }),
        'user'
      )
      const reviewKey = `${parts.fullPath}!${parts.iid}`
      const stopped = postedReviews.get(reviewKey)
      const posted = new Map(
        stopped && now() - stopped.at < PLAN_TTL_MS ? stopped.parts : undefined
      )
      postedReviews.set(reviewKey, { at: now(), parts: posted })
      /** Whether an earlier attempt already posted this part; each one covers a single repeat. */
      const earlier = new Map(posted)
      const landed = (part: string): boolean => {
        const count = earlier.get(part) ?? 0
        if (count > 0) earlier.set(part, count - 1)
        return count > 0
      }
      const record = (part: string) => posted.set(part, (posted.get(part) ?? 0) + 1)
      for (const comment of comments) {
        const part = digestOf({ ...comment })
        if (landed(part)) continue
        const diff = diffs.get(comment.path)
        await rest(host, `${base}/discussions`, {
          method: 'POST',
          body: {
            body: comment.body,
            position: {
              position_type: 'text',
              base_sha: refs.base_sha,
              start_sha: refs.start_sha,
              head_sha: refs.head_sha,
              old_path: diff?.oldPath ?? comment.path,
              new_path: comment.path,
              ...(lineInPatch(diff?.patch ?? '', comment.side, comment.line) ??
                (comment.side === 'left'
                  ? { old_line: comment.line }
                  : { new_line: comment.line })),
            },
          },
          operation: 'review comment',
        })
        record(part)
      }
      const summaryPart = digestOf({ summary: text })
      if (text.trim().length > 0 && !landed(summaryPart)) {
        await rest(host, `${base}/notes`, {
          method: 'POST',
          body: { body: text },
          operation: 'review summary',
        })
        record(summaryPart)
      }
      if (verdict === 'approve')
        await rest(host, `${base}/approve`, {
          method: 'POST',
          body: { sha: String(body.expectedHeadSha) },
          operation: 'approve',
        })
      postedReviews.delete(reviewKey)
      forgetMergeRequest(parts)
      return {
        kind: 'review',
        id: `review:${parts.iid}:${randomUUID()}`.slice(0, 128),
        author: { login: str(user.username, 'user.username', 255), kind: 'user' },
        state: verdict === 'approve' ? 'approved' : 'commented',
        body: cleanText(text, BODY_MAX).text,
        commitSha: String(body.expectedHeadSha),
        createdAt: iso(now()),
      } satisfies GitHubTimelineItem
    },

    'dev.gitlab.rerunFailedJobs': async (command) => {
      const body = devOperationDecoders['dev.gitlab.rerunFailedJobs'].request(command.body)
      const { parts } = prOf(command)
      const host = hostOf(parts.fullPath)
      const checkId = String(body.checkId)
      if (!/^\d{1,20}$/.test(checkId)) throw devError('identity_mismatch', 'check id is malformed')
      const job = obj(
        await rest(host, `${projectId(parts.fullPath)}/jobs/${checkId}`, { operation: 'job read' }),
        'job'
      )
      const current = await readRest(parts)
      // A branch pipeline's jobs carry the branch; a merge request pipeline's carry the merge
      // request's own ref (`refs/merge-requests/7/head`, `…/merge` or `…/train`).
      const ref = optStr(job.ref, 'job.ref', 512)
      const own = /^refs\/merge-requests\/(\d+)\/(?:head|merge|train)$/.exec(ref ?? '')?.[1]
      if (ref !== str(current.source_branch, 'source_branch', 512) && own !== String(parts.iid))
        throw devError('identity_mismatch', 'the job did not run for this merge request branch')
      const pipelineId = String(num(obj(job.pipeline, 'job.pipeline').id, 'job.pipeline.id'))
      await rest(host, `${projectId(parts.fullPath)}/pipelines/${pipelineId}/retry`, {
        method: 'POST',
        operation: 're-run failed jobs',
      })
      forgetMergeRequest(parts)
      return { checkId, runId: pipelineId, observedAt: iso(now()) } satisfies GitHubRerunResult
    },

    'dev.gitlab.createPullRequest': async (command) => {
      const body = devOperationDecoders['dev.gitlab.createPullRequest'].request(command.body)
      const { fullPath, host } = await repoOf(command)
      const headRef = String(body.headRef)
      const baseRef = String(body.baseRef)
      const title = String(body.title)
      if (title.length === 0 || title.length > TITLE_MAX)
        throw devError('invalid_state', `title must be 1..${TITLE_MAX} characters`)
      if (!isBranchName(headRef) || !isBranchName(baseRef) || headRef === baseRef)
        throw devError('identity_mismatch', 'head/base refs must be distinct simple branch names')
      const parts = (iid: number): Parts => ({ fullPath, iid })
      // GitLab allows one open merge request per source/target pair, so a
      // retry reconciles onto the existing one instead of duplicating. A fork's branch of the
      // same name is another source.
      const existing = async () =>
        arr(
          await rest(
            host,
            `${projectId(fullPath)}/merge_requests?state=opened&source_branch=${encodeURIComponent(headRef)}&target_branch=${encodeURIComponent(baseRef)}`,
            { operation: 'merge request search' }
          ),
          'mergeRequests'
        ).find((entry) => {
          const item = obj(entry, 'mergeRequest')
          return String(item.source_project_id) === String(item.target_project_id)
        })
      const found = await existing()
      if (found) {
        forgetSummaries(fullPath)
        const item = obj(found, 'mergeRequest')
        return restPullRequest(parts(num(item.iid, 'iid')), item, { reconciled: true })
      }
      let created: Record<string, unknown>
      try {
        created = obj(
          await rest(host, `${projectId(fullPath)}/merge_requests`, {
            method: 'POST',
            body: {
              source_branch: headRef,
              target_branch: baseRef,
              title: `Draft: ${title}`,
              description: String(body.body),
            },
            operation: 'merge request create',
          }),
          'mergeRequest'
        )
      } catch (error) {
        const again = await existing().catch(() => undefined)
        if (again) {
          forgetSummaries(fullPath)
          const item = obj(again, 'mergeRequest')
          return restPullRequest(parts(num(item.iid, 'iid')), item, { reconciled: true })
        }
        throw error
      }
      forgetSummaries(fullPath)
      return restPullRequest(parts(num(created.iid, 'iid')), created, { reconciled: false })
    },

    'dev.gitlab.updatePlan': async (command) => {
      const body = devOperationDecoders['dev.gitlab.updatePlan'].request(command.body)
      const { pullRequestId, parts } = prOf(command)
      const current = await readRest(parts)
      const pr = await restPullRequest(parts, current)
      if (pr.version !== Number(body.expectedVersion))
        throw devError(
          'stale_version',
          'the merge request read model moved on; refresh before planning'
        )
      const patch = body.patch as Record<string, unknown>
      const normalized: Record<string, unknown> = {}
      for (const key of ['title', 'body', 'draft', 'baseRef', 'state'] as const)
        if (patch[key] !== undefined) normalized[key] = patch[key]
      if (Object.keys(normalized).length === 0)
        throw devError('invalid_state', 'the patch carries no supported fields')
      const entry: Plan = {
        kind: 'update',
        pullRequestId,
        updatedAt: pr.updatedAt,
        patch: normalized,
        expiresAt: now() + PLAN_TTL_MS,
        digest: digestOf({
          kind: 'update',
          pullRequestId,
          updatedAt: pr.updatedAt,
          patch: normalized,
        }),
      }
      return issuePlan(
        entry,
        'dev.gitlab.updateCommit',
        { updatedAt: pr.updatedAt, headSha: pr.headSha },
        'gitlab_mr_update',
        []
      )
    },

    'dev.gitlab.updateCommit': async (command) => {
      const body = devOperationDecoders['dev.gitlab.updateCommit'].request(command.body)
      requireScope(command)
      const entry = livePlan(body.planId, 'update', body.planDigest)
      const parts = bindCommit(command, entry)
      const current = await readRest(parts)
      if (requiredIsoTimestamp(current.updated_at, 'updated_at') !== entry.updatedAt)
        throw devError('stale_version', 'the merge request moved on since the plan was made')
      const state = str(current.state, 'state', 32)
      const patch = entry.patch
      if (patch.state !== undefined && state === 'merged')
        throw devError('invalid_state', 'a merged merge request cannot be closed or reopened')
      const update: Record<string, unknown> = {}
      const baseTitle =
        typeof patch.title === 'string'
          ? String(patch.title).slice(0, TITLE_MAX)
          : displayTitle(str(current.title, 'title', 1024))
      const draft = typeof patch.draft === 'boolean' ? patch.draft : current.draft === true
      // GitLab marks drafts with a title prefix.
      if (typeof patch.title === 'string' || typeof patch.draft === 'boolean')
        update.title = draft ? `Draft: ${baseTitle}` : baseTitle
      if (typeof patch.body === 'string') update.description = String(patch.body).slice(0, BODY_MAX)
      if (typeof patch.baseRef === 'string') {
        if (!isBranchName(String(patch.baseRef)))
          throw devError('identity_mismatch', 'baseRef is not a simple branch name')
        update.target_branch = patch.baseRef
      }
      if (patch.state === 'closed') update.state_event = 'close'
      if (patch.state === 'open') update.state_event = 'reopen'
      const updated = obj(
        await rest(
          hostOf(parts.fullPath),
          `${projectId(parts.fullPath)}/merge_requests/${parts.iid}`,
          {
            method: 'PUT',
            body: update,
            operation: 'merge request update',
          }
        ),
        'mergeRequest'
      )
      plans.delete(String(body.planId))
      forgetMergeRequest(parts)
      return restPullRequest(parts, updated)
    },

    'dev.gitlab.mergePlan': async (command) => {
      const body = devOperationDecoders['dev.gitlab.mergePlan'].request(command.body)
      const { pullRequestId, parts } = prOf(command)
      const { summary } = await readSummary(parts, false)
      if (summary.state !== 'open')
        throw devError('invalid_state', `the merge request is ${summary.state}, not open`)
      if (summary.draft) throw devError('invalid_state', 'draft merge requests cannot be merged')
      if (summary.headSha !== String(body.expectedHeadSha))
        throw devError(
          'stale_version',
          'the merge request head moved on since the caller observed it'
        )
      const method = String(body.method) as GitHubMergeMethod
      const blockers: DevError[] = []
      if (!summary.mergeMethods.includes(method))
        blockers.push(
          blocker('unsupported_capability', `the project does not allow ${method} merges`)
        )
      if (summary.mergeable === 'conflicting')
        blockers.push(blocker('conflicted', 'the merge request has conflicts with its target'))
      if (summary.reviewDecision === 'changes_requested')
        blockers.push(blocker('invalid_state', 'a reviewer requested changes'))
      if (summary.checks.state === 'failure' || summary.checks.failing > 0)
        blockers.push(blocker('invalid_state', 'the pipeline is failing'))
      if (summary.checks.state === 'pending')
        blockers.push(blocker('invalid_state', 'the pipeline is still running'))
      if (summary.mergeState === 'blocked')
        blockers.push(
          blocker('invalid_state', 'GitLab reports the merge request is not ready to merge')
        )
      const deleteBranch = body.deleteBranch === true
      const entry: Plan = {
        kind: 'merge',
        pullRequestId,
        headSha: summary.headSha,
        method,
        deleteBranch,
        blockers,
        expiresAt: now() + PLAN_TTL_MS,
        digest: digestOf({
          kind: 'merge',
          pullRequestId,
          headSha: summary.headSha,
          method,
          deleteBranch,
          blockers,
        }),
      }
      return issuePlan(
        entry,
        'dev.gitlab.mergeCommit',
        { headSha: summary.headSha, method },
        'gitlab_mr_merge',
        blockers
      )
    },

    'dev.gitlab.mergeCommit': async (command) => {
      const body = devOperationDecoders['dev.gitlab.mergeCommit'].request(command.body)
      requireScope(command)
      const entry = livePlan(body.planId, 'merge', body.planDigest)
      const parts = bindCommit(command, entry)
      const host = hostOf(parts.fullPath)
      const current = await readRest(parts)
      if (str(current.state, 'state', 32) !== 'opened')
        throw devError('invalid_state', 'the merge request is not open')
      if (gitSha(current.sha, 'sha') !== entry.headSha)
        throw devError(
          'stale_version',
          'the merge request head moved on since the merge plan was made'
        )
      refuseBlocked(entry.blockers)
      const cross = String(current.source_project_id) !== String(current.target_project_id)
      await rest(host, `${projectId(parts.fullPath)}/merge_requests/${parts.iid}/merge`, {
        method: 'PUT',
        body: {
          sha: entry.headSha,
          squash: entry.method === 'squash',
          should_remove_source_branch: entry.deleteBranch && !cross,
        },
        operation: 'merge',
      })
      plans.delete(String(body.planId))
      forgetMergeRequest(parts)
      forgetProjectReads(parts.fullPath)
      // The merge landed: a read that fails after it must not report it as failed.
      const merged = await readRest(parts).catch((): Record<string, unknown> => ({
        ...current,
        state: 'merged',
      }))
      let headBranchDeleted: boolean | undefined
      if (entry.deleteBranch) {
        const branch = await runGlab([
          'api',
          `${projectId(parts.fullPath)}/repository/branches/${encodeURIComponent(str(merged.source_branch, 'source_branch', 512))}`,
          '--hostname',
          host,
        ])
        headBranchDeleted =
          !cross &&
          branch.exitCode !== 0 &&
          classify(branch, 'source branch read').code === 'not_found'
      }
      return restPullRequest(
        parts,
        merged,
        headBranchDeleted === undefined ? {} : { headBranchDeleted }
      )
    },

    'dev.gitlab.autoMergePlan': async (command) => {
      const body = devOperationDecoders['dev.gitlab.autoMergePlan'].request(command.body)
      const { pullRequestId, parts } = prOf(command)
      const { summary } = await readSummary(parts, false)
      if (summary.state !== 'open')
        throw devError('invalid_state', `the merge request is ${summary.state}, not open`)
      if (summary.headSha !== String(body.expectedHeadSha))
        throw devError(
          'stale_version',
          'the merge request head moved on since the caller observed it'
        )
      const enabled = body.enabled === true
      const method = (body.method ?? summary.mergeMethods[0] ?? 'merge') as GitHubMergeMethod
      const blockers: DevError[] = []
      if (enabled) {
        if (!summary.mergeMethods.includes(method))
          blockers.push(
            blocker('unsupported_capability', `the project does not allow ${method} merges`)
          )
        if (summary.draft)
          blockers.push(
            blocker('invalid_state', 'mark the merge request ready before enabling auto-merge')
          )
        if (summary.checks.state === 'none')
          blockers.push(
            blocker(
              'invalid_state',
              'auto-merge waits for a pipeline, and this merge request has none'
            )
          )
        if (summary.autoMerge)
          blockers.push(blocker('already_completed', 'auto-merge is already enabled'))
      } else if (!summary.autoMerge)
        blockers.push(blocker('already_completed', 'auto-merge is not enabled'))
      const entry: Plan = {
        kind: 'auto-merge',
        pullRequestId,
        headSha: summary.headSha,
        enabled,
        method,
        blockers,
        expiresAt: now() + PLAN_TTL_MS,
        digest: digestOf({
          kind: 'auto-merge',
          pullRequestId,
          headSha: summary.headSha,
          enabled,
          method,
          blockers,
        }),
      }
      return issuePlan(
        entry,
        'dev.gitlab.autoMergeCommit',
        { headSha: summary.headSha, method, enabled: String(enabled) },
        'gitlab_auto_merge',
        blockers
      )
    },

    'dev.gitlab.autoMergeCommit': async (command) => {
      const body = devOperationDecoders['dev.gitlab.autoMergeCommit'].request(command.body)
      requireScope(command)
      const entry = livePlan(body.planId, 'auto-merge', body.planDigest)
      const parts = bindCommit(command, entry)
      const host = hostOf(parts.fullPath)
      const current = await readRest(parts)
      if (gitSha(current.sha, 'sha') !== entry.headSha)
        throw devError('stale_version', 'the merge request head moved on since the plan was made')
      refuseBlocked(entry.blockers)
      const base = `${projectId(parts.fullPath)}/merge_requests/${parts.iid}`
      if (entry.enabled)
        await rest(host, `${base}/merge`, {
          method: 'PUT',
          body: {
            sha: entry.headSha,
            merge_when_pipeline_succeeds: true,
            squash: entry.method === 'squash',
          },
          operation: 'enable auto-merge',
        })
      else
        await rest(host, `${base}/cancel_merge_when_pipeline_succeeds`, {
          method: 'POST',
          operation: 'disable auto-merge',
        })
      plans.delete(String(body.planId))
      forgetMergeRequest(parts)
      return (await readSummary(parts, true)).summary
    },

    'dev.gitlab.syncBranchPlan': async (command) => {
      const body = devOperationDecoders['dev.gitlab.syncBranchPlan'].request(command.body)
      const { pullRequestId, parts } = prOf(command)
      const { summary } = await readSummary(parts, true)
      if (summary.state !== 'open')
        throw devError('invalid_state', `the merge request is ${summary.state}, not open`)
      if (summary.headSha !== String(body.expectedHeadSha))
        throw devError(
          'stale_version',
          'the merge request head moved on since the caller observed it'
        )
      const blockers: DevError[] = []
      if (String(body.method) !== 'rebase')
        blockers.push(
          blocker('unsupported_capability', 'GitLab updates a merge request branch by rebasing it')
        )
      if (summary.behindBy === 0)
        blockers.push(blocker('already_completed', 'the branch already contains its target'))
      if (summary.mergeable === 'conflicting')
        blockers.push(
          blocker('conflicted', 'the branch conflicts with its target; resolve it locally')
        )
      const entry: Plan = {
        kind: 'rebase',
        pullRequestId,
        headSha: summary.headSha,
        blockers,
        expiresAt: now() + PLAN_TTL_MS,
        digest: digestOf({ kind: 'rebase', pullRequestId, headSha: summary.headSha, blockers }),
      }
      return issuePlan(
        entry,
        'dev.gitlab.syncBranchCommit',
        { headSha: summary.headSha, method: 'rebase' },
        'gitlab_branch_rebase',
        blockers
      )
    },

    'dev.gitlab.syncBranchCommit': async (command) => {
      const body = devOperationDecoders['dev.gitlab.syncBranchCommit'].request(command.body)
      requireScope(command)
      const entry = livePlan(body.planId, 'rebase', body.planDigest)
      const parts = bindCommit(command, entry)
      const current = await readRest(parts)
      if (gitSha(current.sha, 'sha') !== entry.headSha)
        throw devError('stale_version', 'the merge request head moved on since the plan was made')
      refuseBlocked(entry.blockers)
      await rest(
        hostOf(parts.fullPath),
        `${projectId(parts.fullPath)}/merge_requests/${parts.iid}/rebase`,
        { method: 'PUT', operation: 'rebase' }
      )
      plans.delete(String(body.planId))
      forgetMergeRequest(parts)
      return (await readSummary(parts, true)).summary
    },
  }

  let registeredCommands = 0
  for (const [operation, handler] of Object.entries(handlers)) {
    if (!handler) continue
    input.authority.registerCommandProvider(operation as DevOperation, async (command) => {
      try {
        return await handler(command)
      } catch (error) {
        const candidate = error as { code?: unknown; message?: unknown; retryable?: unknown }
        if (
          candidate &&
          typeof candidate.code === 'string' &&
          typeof candidate.message === 'string'
        )
          throw {
            code: candidate.code,
            retryable: candidate.retryable === true,
            message: redact(candidate.message),
          }
        throw devError(
          error instanceof Error && error.name === 'UntrustedError'
            ? 'corrupt_state'
            : 'invalid_state',
          redact(error instanceof Error ? error.message : 'gitlab operation failed')
        )
      }
    })
    registeredCommands += 1
  }
  return { commands: Object.keys(handlers) as DevOperation[], registeredCommands }
}
