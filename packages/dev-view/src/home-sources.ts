/*
 * Home's Dev-side sources: running and recent sessions, sessions that need
 * the user, open pull requests and ccusage windows, read from the same runtime
 * operations Dev view, Source control and Usage use. Mappers are pure so each
 * widget's shaping is tested apart from the runtime.
 */
import type {
  GitHubPullRequestSummary,
  HarnessRun,
  Project,
  Repo,
  RuntimeSession,
  Scope,
  UsageAppState,
  UsageBlock,
  Worktree,
} from '@adea-ai/types/dev-runtime'
import { buildDevCommand } from './browser/command'
import type { DevRuntimeService } from './platform'
import { ACTIVITY_STATE_LABELS, formatElapsed } from './resources/activity-model'
import { createScmClient } from './source-control-app/client'
import { providerOf, type ScmProvider } from './source-control-app/model/types'
import { createUsageClient } from './usage-app/client'

/** A Home list row (structurally the Home view's `HomeRow`). */
export type HomeDevRow = Readonly<{ id: string; title: string; detail?: string; status?: string }>

/** Where a Home row opens. */
export type HomeDevTarget =
  | Readonly<{ kind: 'session'; runtimeSessionId: string; projectId?: string }>
  | Readonly<{ kind: 'url'; url: string }>

export type HomeDevAttention = Readonly<{
  id: string
  who: string
  title: string
  detail?: string
  runtimeSessionId: string
  projectId?: string
}>

export type HomeDevUsage = Readonly<{
  id: string
  label: string
  percentLeft: number
  resets?: string
}>

export type HomeDevPullRequests =
  | Readonly<{ state: 'connected'; rows: readonly HomeDevRow[] }>
  | Readonly<{ state: 'disconnected'; provider: ScmProvider }>

export type HomeDevSnapshot = Readonly<{
  running?: readonly HomeDevRow[]
  recent?: readonly HomeDevRow[]
  attention?: readonly HomeDevAttention[]
  pullRequests?: HomeDevPullRequests
  /** Undefined when Usage is off, ccusage is missing or the runtime is not ready: "Set up". */
  usage?: readonly HomeDevUsage[]
  targets: ReadonlyMap<string, HomeDevTarget>
}>

const RUNNING = new Set<HarnessRun['state']>(['resolving', 'starting', 'working'])
const ATTENTION = new Set<HarnessRun['state']>(['awaiting_input', 'awaiting_approval'])
const FINISHED = new Set<HarnessRun['state']>(['completed', 'failed', 'cancelled'])

type Catalog = Readonly<{
  sessions: readonly RuntimeSession[]
  worktrees: readonly Worktree[]
  projectName: (projectId: string) => string | undefined
}>

/**
 * A project's display name when it has none of its own: the folder name of its
 * first repository (`~/Developer/Adea/adea` → `adea`).
 */
export function homeProjectNames(
  projects: readonly Pick<Project, 'id' | 'repoIds'>[],
  repos: readonly Pick<Repo, 'id' | 'canonicalRoot'>[]
): Map<string, string> {
  const folders = new Map(
    repos.map((repo) => [
      repo.id,
      repo.canonicalRoot
        .replace(/[\\/]+$/, '')
        .split(/[\\/]/)
        .at(-1) ?? '',
    ])
  )
  const names = new Map<string, string>()
  for (const project of projects) {
    const name = project.repoIds.map((id) => folders.get(id)).find(Boolean)
    if (name) names.set(project.id, name)
  }
  return names
}

const shortRef = (ref?: string) => ref?.replace(/^refs\/heads\//, '')

function sessionContext(runtimeSessionId: string, catalog: Catalog) {
  const session = catalog.sessions.find((candidate) => candidate.id === runtimeSessionId)
  const worktree = session && catalog.worktrees.find((tree) => tree.id === session.worktreeId)
  const project = session ? catalog.projectName(session.projectId) : undefined
  return {
    session,
    title: session?.displayName || worktree?.title,
    place: [project, shortRef(worktree?.branchRef ?? worktree?.headRef)]
      .filter(Boolean)
      .join(' · '),
  }
}

/** Latest run per session, newest first. */
function latestRuns(runs: readonly HarnessRun[]): HarnessRun[] {
  const latest = new Map<string, HarnessRun>()
  for (const run of runs) {
    const seen = latest.get(run.runtimeSessionId)
    if (!seen || (run.startedAt ?? '') > (seen.startedAt ?? ''))
      latest.set(run.runtimeSessionId, run)
  }
  return [...latest.values()].toSorted((a, b) =>
    (b.startedAt ?? '').localeCompare(a.startedAt ?? '')
  )
}

/** Running now: sessions whose latest run is working, with project · branch · elapsed. */
export function homeRunningRows(
  runs: readonly HarnessRun[],
  catalog: Catalog,
  now: number
): HomeDevRow[] {
  return latestRuns(runs)
    .filter((run) => RUNNING.has(run.state))
    .map((run) => {
      const context = sessionContext(run.runtimeSessionId, catalog)
      const started = run.startedAt ? Date.parse(run.startedAt) : Number.NaN
      const elapsed = Number.isFinite(started)
        ? formatElapsed(Math.max(0, now - started))
        : undefined
      return {
        id: run.runtimeSessionId,
        title: context.title || run.agentProfile.displayName,
        detail: [context.place, elapsed].filter(Boolean).join(' · ') || undefined,
        status: ACTIVITY_STATE_LABELS[run.state],
      }
    })
}

/** Needs you: sessions waiting on an answer or an approval. */
export function homeAttentionItems(
  runs: readonly HarnessRun[],
  catalog: Catalog
): HomeDevAttention[] {
  return latestRuns(runs)
    .filter((run) => ATTENTION.has(run.state))
    .map((run) => {
      const context = sessionContext(run.runtimeSessionId, catalog)
      return {
        id: `session:${run.runtimeSessionId}`,
        who: run.agentProfile.displayName,
        title: context.title || 'Session',
        detail:
          [ACTIVITY_STATE_LABELS[run.state], context.place].filter(Boolean).join(' · ') ||
          undefined,
        runtimeSessionId: run.runtimeSessionId,
        projectId: context.session?.projectId,
      }
    })
}

/** Recent sessions: the latest finished runs, one per session. */
export function homeRecentRows(runs: readonly HarnessRun[], catalog: Catalog): HomeDevRow[] {
  return latestRuns(runs)
    .filter((run) => FINISHED.has(run.state))
    .toSorted((a, b) => (b.finishedAt ?? '').localeCompare(a.finishedAt ?? ''))
    .map((run) => {
      const context = sessionContext(run.runtimeSessionId, catalog)
      return {
        id: run.runtimeSessionId,
        title: context.title || run.agentProfile.displayName,
        detail: context.place || undefined,
        status: ACTIVITY_STATE_LABELS[run.state],
      }
    })
}

const sameLogin = (left: string, right: string) => left.toLowerCase() === right.toLowerCase()

function checksLabel(pr: GitHubPullRequestSummary): string {
  const { checks } = pr
  if (pr.draft) return 'Draft'
  if (checks.state === 'failure' || checks.failing > 0) return 'Checks failing'
  if (checks.state === 'pending' || checks.running > 0)
    return `${checks.running || 'Checks'} running`
  if (pr.reviewDecision === 'changes_requested') return 'Changes requested'
  if (pr.reviewDecision === 'approved') return 'Approved'
  return checks.state === 'success' ? 'Checks passed' : 'Open'
}

/**
 * Pull requests: open ones the viewer wrote or was asked to review, review
 * requests first, newest first.
 */
export function homePullRequestRows(
  prs: readonly GitHubPullRequestSummary[],
  viewers: ReadonlyMap<ScmProvider, string>
): HomeDevRow[] {
  const relevant = prs.flatMap((pr) => {
    const viewer = viewers.get(providerOf(pr.id))
    if (!viewer || pr.state !== 'open') return []
    const requested = pr.requestedReviewers.some(
      (reviewer) => reviewer.kind !== 'team' && sameLogin(reviewer.login, viewer)
    )
    const authored = Boolean(pr.author && sameLogin(pr.author.login, viewer))
    return requested || authored ? [{ pr, requested }] : []
  })
  return relevant
    .toSorted(
      (a, b) =>
        Number(b.requested) - Number(a.requested) || b.pr.updatedAt.localeCompare(a.pr.updatedAt)
    )
    .map(({ pr, requested }) => ({
      id: pr.id,
      title: `${providerOf(pr.id) === 'gitlab' ? '!' : '#'}${pr.number} ${pr.title}`,
      detail: requested ? 'Review requested' : undefined,
      status: checksLabel(pr),
    }))
}

const FIVE_HOURS_MS = 5 * 60 * 60 * 1000

function resetLabel(end: Date, now: number): string {
  const minutes = Math.max(0, Math.round((end.getTime() - now) / 60_000))
  const hours = Math.floor(minutes / 60)
  return `resets in ${hours ? `${hours} h ` : ''}${minutes % 60} min`
}

/**
 * Usage left from ccusage. ccusage reports tokens and cost, not plan quotas,
 * so the one window it knows is Claude Code's 5-hour block: the share of that
 * window still to run, resetting at the block's end. No active block means a
 * fresh window. Off, missing ccusage, or no report: undefined ("Set up").
 */
export function homeUsageRows(
  state: UsageAppState | undefined,
  blocks: readonly UsageBlock[] | undefined,
  now: number
): HomeDevUsage[] | undefined {
  if (!state?.enabled || state.engine.state !== 'ready' || !blocks) return undefined
  const active = blocks.find((block) => block.active && !block.gap)
  if (!active) return [{ id: 'claude-5h', label: 'Claude Code · 5-hour', percentLeft: 100 }]
  const end = new Date(active.endTime)
  const left = Math.max(0, Math.min(1, (end.getTime() - now) / FIVE_HOURS_MS))
  return [
    {
      id: 'claude-5h',
      label: 'Claude Code · 5-hour',
      percentLeft: Math.round(left * 100),
      resets: resetLabel(end, now),
    },
  ]
}

async function harnessRuns(runtime: DevRuntimeService, scope: Scope): Promise<HarnessRun[]> {
  const items: HarnessRun[] = []
  let cursor: string | undefined
  for (let page = 0; page < 5; page += 1) {
    const reply = await runtime.execute(
      buildDevCommand({
        operation: 'dev.harness.runs',
        scope,
        body: { limit: 200, ...(cursor ? { cursor } : {}) },
      })
    )
    if (!reply.ok) throw new Error(reply.error.message)
    const value = reply.value as { items?: unknown[]; nextCursor?: string }
    for (const item of value.items ?? [])
      if (
        item &&
        typeof item === 'object' &&
        typeof (item as HarnessRun).runtimeSessionId === 'string' &&
        typeof (item as HarnessRun).state === 'string'
      )
        items.push(item as HarnessRun)
    if (!value.nextCursor) break
    cursor = value.nextCursor
  }
  return items
}

async function settle<T>(work: Promise<T>): Promise<T | undefined> {
  try {
    return await work
  } catch {
    return undefined
  }
}

/**
 * Reads every Dev-side Home source once. Each source fails on its own: a
 * missing forge or an off Usage app leaves the others intact.
 */
export async function readHomeDevSources(
  runtime: DevRuntimeService,
  options: { projectName?: (projectId: string) => string | undefined; now?: number } = {}
): Promise<HomeDevSnapshot> {
  const scope = runtime.preferenceScope?.()
  const targets = new Map<string, HomeDevTarget>()
  if (!scope || runtime.state().status !== 'ready') return { targets }
  const now = options.now ?? Date.now()
  const scm = createScmClient(runtime, scope)
  const usage = createUsageClient(runtime, () => scope)

  const [runs, sessions, worktrees, usageState, projects, repos] = await Promise.all([
    settle(harnessRuns(runtime, scope)),
    settle(scm.sessions()),
    settle(scm.worktrees()),
    settle(usage.status()),
    settle(scm.projects()),
    settle(scm.repos()),
  ])
  const folderNames = homeProjectNames(projects ?? [], repos ?? [])
  const catalog: Catalog = {
    sessions: sessions ?? [],
    worktrees: worktrees ?? [],
    projectName: (id) => options.projectName?.(id) ?? folderNames.get(id),
  }
  for (const session of catalog.sessions)
    targets.set(session.id, {
      kind: 'session',
      runtimeSessionId: session.id,
      projectId: session.projectId,
    })

  const ready = usageState?.enabled && usageState.engine.state === 'ready'
  const report = ready ? await settle(usage.report({ granularity: 'blocks' })) : undefined

  return {
    targets,
    running: runs ? homeRunningRows(runs, catalog, now) : undefined,
    recent: runs ? homeRecentRows(runs, catalog) : undefined,
    attention: runs ? homeAttentionItems(runs, catalog) : undefined,
    pullRequests: repos ? await readPullRequests(scm, repos, targets) : undefined,
    usage: homeUsageRows(usageState, report?.blocks, now),
  }
}

async function readPullRequests(
  scm: ReturnType<typeof createScmClient>,
  repos: readonly Repo[],
  targets: Map<string, HomeDevTarget>
): Promise<HomeDevPullRequests | undefined> {
  const forged = repos.flatMap((repo) =>
    repo.remote?.provider === 'github' || repo.remote?.provider === 'gitlab'
      ? [[repo.id, repo.remote.provider] as const]
      : []
  )
  scm.setRepoProviders(forged)
  // GitHub is the default forge when no repository names one, as in Source control.
  const providers = new Set<ScmProvider>(forged.map(([, provider]) => provider))
  if (providers.size === 0) providers.add('github')
  const viewers = new Map<ScmProvider, string>()
  for (const provider of providers) {
    const account = await settle(scm.account(provider))
    if (account?.login) viewers.set(provider, account.login)
  }
  if (viewers.size === 0) return { state: 'disconnected', provider: [...providers][0]! }
  const pages = await Promise.all(
    forged
      .filter(([, provider]) => viewers.has(provider))
      .map(([repoId]) => settle(scm.summaries(repoId, 'open')))
  )
  const prs = pages.flatMap((page) => page?.items ?? [])
  for (const pr of prs) targets.set(pr.id, { kind: 'url', url: pr.url })
  return { state: 'connected', rows: homePullRequestRows(prs, viewers) }
}
