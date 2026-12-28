/*
 * Home's Dev-side sources: running and recent sessions, sessions that need
 * the user and open pull requests, read from the same runtime operations Dev view and
 * Source control use. Usage left comes from the subscriptions themselves (the host's usage limits),
 * not from here. Mappers are pure so each
 * widget's shaping is tested apart from the runtime.
 */
import type {
  GitHubPullRequestSummary,
  HarnessRun,
  Project,
  Repo,
  RuntimeSession,
  Scope,
  Worktree,
} from '@adea-ai/types/dev-runtime'
import { buildDevCommand } from './browser/command'
import type { DevRuntimeService } from './platform'
import { endNeedsYou } from './layout/needs-you'
import { ACTIVITY_STATE_LABELS } from './resources/activity-model'
import { createScmClient, OPEN_PAGES, readRequestPages, refused } from './source-control-app/client'
import { cliAgentNamed, detectCliAgent, type CliAgent } from './terminal/agents'
import { rememberedTerminalAgent } from './terminal/running-agents'
import { approvalCount, changesRequested, sameLogin } from './source-control-app/model/status'
import { providerOf, type ScmProvider } from './source-control-app/model/types'

/** For Needs you and the notifications: a wait the person already saw in Dev view. */
export { needsYouSeen, needsYouWaiting } from './layout/needs-you'

/** What a row's status dot says (structurally the Home view's `HomeTone`). */
export type HomeDevTone = 'accent' | 'success' | 'warning' | 'danger' | 'info' | 'neutral'

/** A Home list row (structurally the Home view's `HomeRow`). */
export type HomeDevRow = Readonly<{
  id: string
  title: string
  /** Muted context beside the title: project · branch. */
  detail?: string
  /** The state in words; Home shows it as the row's tooltip. */
  status?: string
  /** The status dot's color. */
  tone?: HomeDevTone
  /** The dot pulses: work is happening now. */
  live?: boolean
  /** A short reference before the title, such as `!412`. */
  reference?: string
  /** A short figure at the row's end, such as elapsed time. */
  meta?: string
  /** The viewer was asked to review this one. */
  review?: boolean
}>

export { requestDevSessionOpen, type DevOpenRequest } from './layout/open-request'

/** Where a Home row opens. */
export type HomeDevTarget =
  | Readonly<{ kind: 'session'; runtimeSessionId: string; projectId?: string }>
  | Readonly<{ kind: 'url'; url: string }>

export type HomeDevAttention = Readonly<{
  id: string
  who: string
  title: string
  detail?: string
  /** What the session waits for, in a few words: "Approval", "Reply", "Sign-in". */
  need?: string
  /** When it started waiting, when the host says so. */
  since?: string
  runtimeSessionId: string
  projectId?: string
  /** The terminal the waiting program runs in, when it is a terminal program (OSC 7501). */
  terminalId?: string
  /** The host holds what it asked and it runs in no terminal: only the session's chat shows it. */
  chat?: true
  /** The harness that waits (`claude-code`, `pi`), when known: its logo stands for it. */
  harnessId?: string
  /**
   * A structured harness's permission request the host holds for the person: answerable in place
   * with `answerHomeHarnessApproval`, which sends these host facts back unchanged.
   */
  approval?: Readonly<{
    harnessRunId: string
    generation: number
    requestId: string
    effectDigest: string
  }>
}>

export type HomeDevPullRequests =
  | Readonly<{ state: 'connected'; rows: readonly HomeDevRow[] }>
  | Readonly<{ state: 'disconnected'; provider: ScmProvider }>
  /** A forge, or the list of repositories, has never answered: there may be open ones. */
  | Readonly<{
      state: 'unread'
      /** The rest did answer, now or last time, and has none open: what was shown before is gone. */
      othersRead?: true
    }>

export type HomeDevSnapshot = Readonly<{
  running?: readonly HomeDevRow[]
  recent?: readonly HomeDevRow[]
  attention?: readonly HomeDevAttention[]
  pullRequests?: HomeDevPullRequests
  /** Some of the host's sessions could not be read: a list absent here is unknown, not empty. */
  sessionsFailed?: boolean
  targets: ReadonlyMap<string, HomeDevTarget>
}>

const RUNNING = new Set<HarnessRun['state']>(['resolving', 'starting', 'working'])
const ATTENTION = new Set<HarnessRun['state']>(['awaiting_input', 'awaiting_approval'])
const FINISHED = new Set<HarnessRun['state']>(['completed', 'failed', 'cancelled'])

type Catalog = Readonly<{
  sessions: readonly RuntimeSession[]
  worktrees: readonly Worktree[]
  projectName: (projectId: string) => string | undefined
  /** A harness installation's family (`claude-code`, `pi`), by installation id, when read. */
  harnessFamily?: (installationId: string) => string | undefined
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

/**
 * Who a run is, as a person reads it: its harness (`Pi`, `Claude Code`). Runs recorded before the
 * host named the harness carry the agent profile id there (`prf_…`), which is never shown.
 */
function runName(run: HarnessRun): string | undefined {
  const name = run.agentProfile.displayName.trim()
  return name && name !== run.agentProfile.id ? name : undefined
}

/** A session's label: its own title, else "Pi session" for a session nobody has named yet. */
function sessionLabel(context: { title?: string }, run: HarnessRun): string {
  if (context.title) return context.title
  const name = runName(run)
  return name ? `${name} session` : 'Session'
}

/**
 * Latest run per agent, newest first: a session's own, and each one running `alongside` it in
 * another terminal, which never stands in for the session's own.
 */
function latestRuns(runs: readonly HarnessRun[]): HarnessRun[] {
  const latest = new Map<string, HarnessRun>()
  for (const run of runs) {
    const agent = run.alongside
      ? `${run.runtimeSessionId}\n${run.terminalId ?? run.id}`
      : run.runtimeSessionId
    const seen = latest.get(agent)
    if (!seen || (run.startedAt ?? '') > (seen.startedAt ?? '')) latest.set(agent, run)
  }
  return [...latest.values()].toSorted((a, b) =>
    (b.startedAt ?? '').localeCompare(a.startedAt ?? '')
  )
}

/** The first of each session's runs: a session is one row however many agents it has. */
function onePerSession(runs: readonly HarnessRun[]): HarnessRun[] {
  const listed = new Set<string>()
  return runs.filter((run) => {
    if (listed.has(run.runtimeSessionId)) return false
    listed.add(run.runtimeSessionId)
    return true
  })
}

/** Elapsed time in one unit, short enough for a row's end: `45s`, `12m`, `3h`, `2d`. */
export function homeShortElapsed(ms: number): string | undefined {
  if (!Number.isFinite(ms) || ms < 0) return undefined
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 1) return `${Math.floor(ms / 1000)}s`
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`
}

/** The terminal a run's agent runs in, while it is still open. */
function boundTerminal(
  run: HarnessRun,
  terminals: readonly HomeDevTerminal[]
): HomeDevTerminal | undefined {
  const terminal = run.terminalId
    ? terminals.find((candidate) => candidate.id === run.terminalId)
    : undefined
  return terminal?.state === 'running' ? terminal : undefined
}

/** A terminal agent that says it is working (OSC 7501), whatever its run last recorded. */
const terminalWorking = (terminal: HomeDevTerminal | undefined) =>
  terminal?.agentStatus?.state === 'working'

/** Who a terminal's agent is: the program's own name, else the agent its pane last showed. */
function terminalAgent(terminal: HomeDevTerminal): CliAgent | undefined {
  const app = terminal.agentStatus?.app
  return (app ? detectCliAgent(app) : undefined) ?? rememberedTerminalAgent(terminal.id)
}

const terminalAgentName = (terminal: HomeDevTerminal) => terminalAgent(terminal)?.name

/**
 * Which harness a run is: its installation's family, else the agent of the terminal it runs in,
 * else the harness its name stands for (an inventory that could not be read).
 */
function runHarnessId(
  run: HarnessRun,
  catalog: Catalog,
  terminal: HomeDevTerminal | undefined
): string | undefined {
  return (
    catalog.harnessFamily?.(run.installationId) ??
    (terminal ? terminalAgent(terminal)?.id : undefined) ??
    cliAgentNamed(runName(run))?.id
  )
}

/**
 * Running now: sessions whose latest run is working, with project · branch and elapsed time. A TUI
 * agent in a terminal (Claude Code, Codex) counts while it reports it is working, both when Adea
 * launched it as a run and when it was started from a pane, since its run state lags behind it.
 */
export function homeRunningRows(
  runs: readonly HarnessRun[],
  catalog: Catalog,
  now: number,
  terminals: readonly HomeDevTerminal[] = []
): HomeDevRow[] {
  const rows: HomeDevRow[] = onePerSession(
    latestRuns(runs).filter(
      (run) => RUNNING.has(run.state) || terminalWorking(boundTerminal(run, terminals))
    )
  ).map((run) => {
    const context = sessionContext(run.runtimeSessionId, catalog)
    const started = run.startedAt ? Date.parse(run.startedAt) : Number.NaN
    const working = run.state === 'working' || !RUNNING.has(run.state)
    return {
      id: run.runtimeSessionId,
      title: sessionLabel(context, run),
      detail: context.place || undefined,
      status: ACTIVITY_STATE_LABELS[working ? 'working' : run.state],
      tone: working ? 'accent' : 'info',
      ...(working ? { live: true } : {}),
      meta: Number.isFinite(started) ? homeShortElapsed(Math.max(0, now - started)) : undefined,
    }
  })
  const listed = new Set(rows.map((row) => row.id))
  for (const terminal of terminals) {
    if (terminal.state !== 'running' || !terminalWorking(terminal)) continue
    if (listed.has(terminal.runtimeSessionId)) continue
    const context = sessionContext(terminal.runtimeSessionId, catalog)
    if (!context.session) continue
    listed.add(terminal.runtimeSessionId)
    const who = terminalAgentName(terminal)
    rows.push({
      id: terminal.runtimeSessionId,
      title: context.title || (who ? `${who} session` : 'Terminal session'),
      detail: context.place || undefined,
      status: ACTIVITY_STATE_LABELS.working,
      tone: 'accent',
      live: true,
    })
  }
  return rows
}

/** What a terminal program said it is blocked on (OSC 7501), as a Needs you item says it. */
const TERMINAL_NEEDS: Readonly<Record<string, string>> = {
  permission: 'Approval',
  question: 'Answer',
  auth: 'Sign-in',
}

/** The id prefix of a Needs you item that is one harness permission request. */
const HARNESS_APPROVAL = 'harness-approval:'

const RUN_NEEDS: Partial<Record<HarnessRun['state'], string>> = {
  awaiting_approval: 'Approval',
  awaiting_input: 'Reply',
}

/** A terminal and what the program in it last reported (`dev.terminal.list`). */
export type HomeDevTerminal = Readonly<{
  id: string
  runtimeSessionId: string
  state: string
  agentStatus?: Readonly<{ state: string; kind?: string; message?: string; app?: string }>
}>

/** The verbs the host starts a permission prompt with (`Run npm test`, `Edit src/app.ts`). */
const APPROVAL_VERBS = /^(Run|Edit|Delete|Move|Read|Fetch|Use) /

/**
 * A permission request as a headline: "Claude Code wants to run npm test" when the prompt is one
 * of the host's verb-first lines, else the harness's own words after its name.
 */
export function homeApprovalHeadline(who: string, prompt: string): string {
  const line = oneLine(prompt)
  if (!line) return homeNeedHeadline(who, 'Approval')
  return APPROVAL_VERBS.test(line)
    ? `${who} wants to ${line.slice(0, 1).toLowerCase()}${line.slice(1)}`
    : `${who}: ${line}`
}

const TOOL_VERBS: Readonly<Record<string, string>> = {
  bash: 'run',
  shell: 'run',
  edit: 'edit',
  multiedit: 'edit',
  write: 'write',
  read: 'read',
  webfetch: 'fetch',
}

/**
 * A terminal agent's terse tool request ("approve Bash: git merge feat/checkout") as a sentence:
 * "Claude Code wants to run git merge feat/checkout". Other words are left as the agent said them.
 */
function toolRequestHeadline(who: string, said: string): string | undefined {
  const match = /^approve ([A-Za-z][\w.-]*):\s*(.+)$/i.exec(said)
  if (!match) return undefined
  const [, tool = '', detail = ''] = match
  const verb = TOOL_VERBS[tool.toLowerCase()]
  return verb ? `${who} wants to ${verb} ${detail}` : `${who} wants to use ${tool}: ${detail}`
}

/** One line of a program's own words, for a Needs you headline. */
function oneLine(text: string | undefined): string | undefined {
  const line = text?.replace(/\s+/g, ' ').trim()
  return line ? line : undefined
}

/**
 * Needs you headlines say who asks for what, in the agent's or the program's own words where it
 * gave them: "Claude Code wants to run npm test", or what a terminal agent reported over OSC 7501
 * ("Claude needs your permission to use Bash"). The session's own name moves to the detail.
 */
export function homeNeedHeadline(who: string, need: string | undefined, words?: string): string {
  const said = oneLine(words)
  if (said) return toolRequestHeadline(who, said) ?? said
  switch (need) {
    case 'Approval':
      return `${who} is waiting for your approval`
    case 'Reply':
    case 'Answer':
      return `${who} is waiting for your reply`
    case 'Sign-in':
      return `${who} needs you to sign in`
    default:
      return `${who} is waiting for you`
  }
}

/**
 * Needs you: sessions waiting on an answer or an approval, the same ones the Dev sidebar marks.
 * A run waiting in a session nobody has touched yet (the default agent waiting for its first
 * message) is not one. A terminal program that reported it is blocked (OSC 7501: a TUI agent
 * asking to run a tool, asking a question, or asking to sign in) is one too, for its session,
 * when no run already says so.
 */
export function homeAttentionItems(
  runs: readonly HarnessRun[],
  catalog: Catalog,
  terminals: readonly HomeDevTerminal[] = []
): HomeDevAttention[] {
  const items: HomeDevAttention[] = []
  const seen = new Set<string>()
  for (const run of latestRuns(runs)) {
    // Each permission request the harness waits on is its own item, answerable here, whatever
    // the run reports meanwhile.
    const approvals = run.pendingApprovals ?? []
    if (!ATTENTION.has(run.state) && approvals.length === 0) continue
    const context = sessionContext(run.runtimeSessionId, catalog)
    const harnessId = runHarnessId(run, catalog, boundTerminal(run, terminals))
    if (approvals.length > 0) {
      seen.add(run.runtimeSessionId)
      for (const approval of approvals)
        items.push({
          id: `${HARNESS_APPROVAL}${run.id}:${approval.requestId}`,
          who: runName(run) ?? 'Agent',
          title: homeApprovalHeadline(runName(run) ?? 'Agent', approval.prompt),
          detail: [sessionLabel(context, run), context.place].filter(Boolean).join(' · '),
          need: 'Approval',
          since: approval.requestedAt,
          runtimeSessionId: run.runtimeSessionId,
          projectId: context.session?.projectId,
          ...(run.terminalId ? {} : { chat: true as const }),
          ...(harnessId ? { harnessId } : {}),
          approval: {
            harnessRunId: run.id,
            generation: approval.generation,
            requestId: approval.requestId,
            effectDigest: approval.effectDigest,
          },
        })
      continue
    }
    if (run.state === 'awaiting_input' && context.session?.hasActivity === false) continue
    // A terminal agent that says it is working is not waiting on anyone, whatever its run says.
    if (run.state === 'awaiting_input' && terminalWorking(boundTerminal(run, terminals))) continue
    seen.add(run.runtimeSessionId)
    // Two of the session's agents wait: the session is one item, and an approval names it.
    const id = `session:${run.runtimeSessionId}`
    const other = items.findIndex((item) => item.id === id)
    if (other !== -1) {
      if (run.state !== 'awaiting_approval' || items[other]!.need === 'Approval') continue
      items.splice(other, 1)
    }
    const who = runName(run) ?? 'Agent'
    // A terminal agent's own words about what it waits for, when it reported them.
    const bound = run.terminalId
      ? terminals.find((terminal) => terminal.id === run.terminalId)
      : undefined
    const asked = oneLine(run.pendingQuestion?.prompt)
    const need = asked ? 'Reply' : RUN_NEEDS[run.state]
    const words =
      bound?.state === 'running' && bound.agentStatus?.state === 'blocked'
        ? bound.agentStatus.message
        : undefined
    items.push({
      id,
      who,
      title: asked ? `${who} asks: ${asked}` : homeNeedHeadline(who, need, words),
      detail: [sessionLabel(context, run), context.place].filter(Boolean).join(' · ') || undefined,
      need,
      runtimeSessionId: run.runtimeSessionId,
      projectId: context.session?.projectId,
      ...(run.terminalId ? { terminalId: run.terminalId } : asked ? { chat: true as const } : {}),
      ...(harnessId ? { harnessId } : {}),
    })
  }
  for (const terminal of terminals) {
    if (terminal.state !== 'running' || terminal.agentStatus?.state !== 'blocked') continue
    if (seen.has(terminal.runtimeSessionId)) continue
    const context = sessionContext(terminal.runtimeSessionId, catalog)
    if (!context.session) continue
    seen.add(terminal.runtimeSessionId)
    const need = TERMINAL_NEEDS[terminal.agentStatus.kind ?? ''] ?? 'Input'
    const agent = terminalAgent(terminal)
    const who = agent?.name ?? 'Terminal'
    items.push({
      id: `session:${terminal.runtimeSessionId}`,
      who,
      title: homeNeedHeadline(who, need, terminal.agentStatus.message),
      detail: [context.title || 'Terminal session', context.place].filter(Boolean).join(' · '),
      need,
      runtimeSessionId: terminal.runtimeSessionId,
      projectId: context.session.projectId,
      terminalId: terminal.id,
      ...(agent ? { harnessId: agent.id } : {}),
    })
  }
  return items
}

const FINISHED_TONES: Partial<Record<HarnessRun['state'], HomeDevTone>> = {
  completed: 'success',
  failed: 'danger',
}

/** Recent sessions: the latest finished runs, one per session, with how long ago each ended. */
export function homeRecentRows(
  runs: readonly HarnessRun[],
  catalog: Catalog,
  now?: number,
  terminals: readonly HomeDevTerminal[] = []
): HomeDevRow[] {
  const latest = latestRuns(runs)
  // A session another agent still works or waits in has not finished.
  const live = new Set(
    [
      ...latest.filter((run) => RUNNING.has(run.state) || ATTENTION.has(run.state)),
      ...terminals.filter((terminal) => terminal.state === 'running' && terminalWorking(terminal)),
    ].map((entry) => entry.runtimeSessionId)
  )
  return onePerSession(
    latest
      .filter((run) => FINISHED.has(run.state) && !live.has(run.runtimeSessionId))
      .toSorted((a, b) => (b.finishedAt ?? '').localeCompare(a.finishedAt ?? ''))
  ).map((run) => {
    const context = sessionContext(run.runtimeSessionId, catalog)
    const finished = run.finishedAt ? Date.parse(run.finishedAt) : Number.NaN
    return {
      id: run.runtimeSessionId,
      title: sessionLabel(context, run),
      detail: context.place || undefined,
      status: ACTIVITY_STATE_LABELS[run.state],
      tone: FINISHED_TONES[run.state] ?? 'neutral',
      meta:
        now !== undefined && Number.isFinite(finished)
          ? homeShortElapsed(Math.max(0, now - finished))
          : undefined,
    }
  })
}

/** Approved as Source control's review chip reads it: decided, or approved where none is required. */
const approved = (pr: GitHubPullRequestSummary) =>
  pr.reviewDecision === 'approved' || (pr.reviewDecision === undefined && approvalCount(pr) > 0)

function checksLabel(pr: GitHubPullRequestSummary): string {
  const { checks } = pr
  if (pr.draft) return 'Draft'
  if (checks.state === 'failure' || checks.failing > 0) return 'Checks failing'
  if (checks.state === 'pending' || checks.running > 0) return 'Checks running'
  if (changesRequested(pr)) return 'Changes requested'
  if (approved(pr)) return 'Approved'
  return checks.state === 'success' ? 'Checks passed' : 'Open'
}

function checksTone(pr: GitHubPullRequestSummary): HomeDevTone {
  const { checks } = pr
  if (pr.draft) return 'neutral'
  if (checks.state === 'failure' || checks.failing > 0) return 'danger'
  if (checks.state === 'pending' || checks.running > 0) return 'warning'
  if (changesRequested(pr)) return 'warning'
  return approved(pr) || checks.state === 'success' ? 'success' : 'neutral'
}

const referenceOf = (pr: GitHubPullRequestSummary) =>
  `${providerOf(pr.id) === 'gitlab' ? '!' : '#'}${pr.number}`

/** `acme/web` of `gh:acme/web#12`. */
const repositoryOf = (pr: GitHubPullRequestSummary) =>
  pr.id.replace(/^[a-z]+:/, '').replace(/[#!]\d+$/, '')

/**
 * Pull requests: open ones the viewer wrote or was asked to review, review
 * requests first, newest first.
 */
export function homePullRequestRows(
  prs: readonly GitHubPullRequestSummary[],
  viewers: ReadonlyMap<ScmProvider, string>
): HomeDevRow[] {
  const listed = new Set<string>()
  const relevant = prs.flatMap((pr) => {
    const viewer = viewers.get(providerOf(pr.id))
    if (!viewer || pr.state !== 'open') return []
    const requested = pr.requestedReviewers.some(
      (reviewer) => reviewer.kind !== 'team' && sameLogin(reviewer.login, viewer)
    )
    const authored = Boolean(pr.author && sameLogin(pr.author.login, viewer))
    if (!requested && !authored) return []
    // A repository checked out twice is read twice, and both reads name the same pull requests:
    // by id, or only by address when one checkout still has the name from before a rename.
    const names = [pr.id.toLowerCase(), pr.url.toLowerCase()]
    if (names.some((name) => listed.has(name))) return []
    for (const name of names) listed.add(name)
    return [{ pr, requested, reference: referenceOf(pr) }]
  })
  /** The same number in two repositories: their names, or whole paths where the names match. */
  const repository = (entry: (typeof relevant)[number]) => {
    const same = relevant.filter((other) => other.reference === entry.reference)
    if (same.length < 2) return undefined
    const path = repositoryOf(entry.pr)
    const name = path.split('/').at(-1)
    return same.some(
      (other) => other !== entry && repositoryOf(other.pr).split('/').at(-1) === name
    )
      ? path
      : name
  }
  return relevant
    .toSorted(
      (a, b) =>
        Number(b.requested) - Number(a.requested) || b.pr.updatedAt.localeCompare(a.pr.updatedAt)
    )
    .map((entry) => {
      const { pr, requested, reference } = entry
      const detail = repository(entry)
      return {
        id: pr.id,
        title: pr.title,
        reference,
        ...(detail ? { detail } : {}),
        status: [requested ? 'Review requested' : undefined, checksLabel(pr)]
          .filter(Boolean)
          .join(' · '),
        tone: checksTone(pr),
        ...(requested ? { review: true } : {}),
      }
    })
}

/**
 * Answers a harness permission request from Needs you (`dev.session.answerHarnessApproval`). The
 * host checks the session, generation, run, request and digest the item carries, and picks the
 * harness's option itself. Rejects with the host's reason when it refuses.
 */
export async function answerHomeHarnessApproval(
  runtime: DevRuntimeService,
  item: HomeDevAttention,
  decision: 'approved' | 'denied'
): Promise<void> {
  const scope = runtime.preferenceScope?.()
  const approval = item.approval
  if (!scope || !approval) throw new Error('This approval cannot be answered here.')
  const reply = await runtime.execute(
    buildDevCommand({
      operation: 'dev.session.answerHarnessApproval',
      scope,
      body: {
        runtimeSessionId: item.runtimeSessionId,
        expectedGeneration: approval.generation,
        harnessRunId: approval.harnessRunId,
        approvalRequestId: approval.requestId,
        effectDigest: approval.effectDigest,
        decision,
      },
      resource: {
        kind: 'runtime_session',
        id: item.runtimeSessionId,
        generation: approval.generation,
      },
    })
  )
  if (!reply.ok) throw refusal(reply.error)
}

const refusal = ({ code, message }: Readonly<{ code: string; message: string }>) =>
  Object.assign(new Error(message), { code })

/** The list, or `none` from a host that has no such thing (one that only controls others). */
const listOr = <T, None>(list: Promise<T[]>, none: None): Promise<T[] | None> =>
  list.catch((error: unknown) => {
    if ((error as { code?: unknown }).code !== 'capability_unavailable') throw error
    return none
  })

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
    if (!reply.ok) throw refusal(reply.error)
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

/** Each harness installation's family (`claude-code`, `pi`), by installation id. */
async function harnessFamilies(
  runtime: DevRuntimeService,
  scope: Scope
): Promise<Map<string, string>> {
  const reply = await runtime.execute(
    buildDevCommand({ operation: 'dev.harness.inventory', scope, body: {} })
  )
  if (!reply.ok) throw new Error(reply.error.message)
  const families = new Map<string, string>()
  for (const item of (reply.value as { items?: unknown[] }).items ?? []) {
    const { id, family } = (item ?? {}) as { id?: unknown; family?: unknown }
    if (typeof id === 'string' && typeof family === 'string') families.set(id, family)
  }
  return families
}

async function liveTerminals(runtime: DevRuntimeService, scope: Scope): Promise<HomeDevTerminal[]> {
  const reply = await runtime.execute(
    buildDevCommand({ operation: 'dev.terminal.list', scope, body: { limit: 500 } })
  )
  if (!reply.ok) throw refusal(reply.error)
  const items = (reply.value as { items?: unknown[] }).items ?? []
  return items.filter(
    (item): item is HomeDevTerminal =>
      Boolean(item) &&
      typeof item === 'object' &&
      typeof (item as HomeDevTerminal).id === 'string' &&
      typeof (item as HomeDevTerminal).runtimeSessionId === 'string' &&
      typeof (item as HomeDevTerminal).state === 'string'
  )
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
  options: {
    projectName?: (projectId: string) => string | undefined
    now?: number
    /**
     * Only what Needs you shows (the notifications read while Home is closed): the pull
     * requests, which ask every forge, are left out.
     */
    attentionOnly?: boolean
    /**
     * Called with the sessions (running, recent, Needs you) as soon as they are read, before the
     * pull requests, which ask every forge and can take seconds: Home draws those widgets first.
     */
    onSessions?: (snapshot: HomeDevSnapshot) => void
  } = {}
): Promise<HomeDevSnapshot> {
  const scope = runtime.preferenceScope?.()
  const targets = new Map<string, HomeDevTarget>()
  if (!scope || runtime.state().status !== 'ready') return { targets }
  const now = options.now ?? Date.now()
  const scm = createScmClient(runtime, scope)

  const [allRuns, sessions, worktrees, projects, repos, terminals, families] = await Promise.all([
    settle(listOr(harnessRuns(runtime, scope), [])),
    settle(listOr(scm.sessions(), [])),
    settle(scm.worktrees()),
    settle(scm.projects()),
    settle(listOr(scm.repos(), null)),
    settle(listOr(liveTerminals(runtime, scope), [])),
    settle(harnessFamilies(runtime, scope)),
  ])
  // An archived session keeps its runs on the host, but it is not listed and cannot be opened.
  const listed = sessions && new Set(sessions.map((session) => session.id))
  const runs = listed ? allRuns?.filter((run) => listed.has(run.runtimeSessionId)) : allRuns
  const folderNames = homeProjectNames(projects ?? [], repos ?? [])
  const catalog: Catalog = {
    sessions: sessions ?? [],
    worktrees: worktrees ?? [],
    projectName: (id) => options.projectName?.(id) ?? folderNames.get(id),
    harnessFamily: (installationId) => families?.get(installationId),
  }
  for (const session of catalog.sessions)
    targets.set(session.id, {
      kind: 'session',
      runtimeSessionId: session.id,
      projectId: session.projectId,
    })

  const running = runs && homeRunningRows(runs, catalog, now, terminals ?? [])
  const sessionsSnapshot: HomeDevSnapshot = {
    targets,
    ...(runs && sessions && terminals ? {} : { sessionsFailed: true }),
    // An agent started in a terminal works there without a run: none found is not none running.
    running: terminals || running?.length ? running : undefined,
    recent: runs ? homeRecentRows(runs, catalog, now, terminals ?? []) : undefined,
    // A guess would bring back a removed session's wait; unread, what was shown stays.
    attention:
      runs && sessions && terminals ? homeAttentionItems(runs, catalog, terminals) : undefined,
  }
  if (sessions && sessionsSnapshot.attention) {
    const waiting = new Set(sessionsSnapshot.attention.map((item) => item.runtimeSessionId))
    endNeedsYou(sessions.map((session) => session.id).filter((id) => !waiting.has(id)))
  }
  if (options.attentionOnly || repos === null) return sessionsSnapshot
  if (!repos) return { ...sessionsSnapshot, pullRequests: { state: 'unread' } }
  options.onSessions?.({ ...sessionsSnapshot, targets: new Map(targets) })
  return { ...sessionsSnapshot, pullRequests: await readPullRequests(runtime, scm, repos, targets) }
}

/** What the forges last answered, so one that stops answering (offline, rate limited) keeps it. */
type LastForgeReads = Readonly<{
  logins: Map<ScmProvider, string>
  open: Map<string, readonly GitHubPullRequestSummary[]>
}>
const lastForgeReads = new WeakMap<DevRuntimeService, LastForgeReads>()

function lastReadsOf(runtime: DevRuntimeService): LastForgeReads {
  const known = lastForgeReads.get(runtime)
  if (known) return known
  const fresh: LastForgeReads = { logins: new Map(), open: new Map() }
  lastForgeReads.set(runtime, fresh)
  return fresh
}

async function readPullRequests(
  runtime: DevRuntimeService,
  scm: ReturnType<typeof createScmClient>,
  repos: readonly Repo[],
  targets: Map<string, HomeDevTarget>
): Promise<HomeDevPullRequests> {
  const forged = repos.flatMap((repo) =>
    repo.remote?.provider === 'github' || repo.remote?.provider === 'gitlab'
      ? [[repo.id, repo.remote.provider] as const]
      : []
  )
  scm.setRepoProviders(forged)
  // GitHub is the default forge when no repository names one, as in Source control.
  const providers = new Set<ScmProvider>(forged.map(([, provider]) => provider))
  if (providers.size === 0) providers.add('github')
  const last = lastReadsOf(runtime)
  const viewers = new Map<ScmProvider, string>()
  let unread = false
  for (const provider of providers) {
    try {
      last.logins.set(provider, (await scm.account(provider)).login)
    } catch (error) {
      if (refused(error)) last.logins.delete(provider)
      else if (!last.logins.has(provider)) unread = true
    }
    const login = last.logins.get(provider)
    if (login) viewers.set(provider, login)
  }
  if (viewers.size === 0)
    return unread
      ? { state: 'unread', othersRead: true }
      : { state: 'disconnected', provider: [...providers][0]! }
  const pages = await Promise.all(
    forged
      .filter(([, provider]) => viewers.has(provider))
      .map(async ([repoId]) => {
        try {
          last.open.set(repoId, (await readRequestPages(scm, repoId, 'open', OPEN_PAGES)).items)
        } catch (error) {
          if (refused(error)) last.open.delete(repoId)
          else if (!last.open.has(repoId)) unread = true
        }
        return last.open.get(repoId) ?? []
      })
  )
  const prs = pages.flat()
  for (const pr of prs) targets.set(pr.id, { kind: 'url', url: pr.url })
  const rows = homePullRequestRows(prs, viewers)
  return unread && rows.length === 0
    ? { state: 'unread', othersRead: true }
    : { state: 'connected', rows }
}

/**
 * The projects on this machine and the forge repositories bound to them, for a prompt link
 * (adea#398) to name its project from. Read from this window's own authorized registry; nothing
 * is fetched from the forge and no repository is cloned or scanned.
 */
export async function readPromptLinkProjects(runtime: DevRuntimeService): Promise<
  readonly Readonly<{
    projectId: string
    name: string
    provider: 'github' | 'gitlab' | 'other'
    host: string
    ownerPath: string
  }>[]
> {
  const scope = runtime.preferenceScope?.()
  if (!scope || runtime.state().status !== 'ready') return []
  const scm = createScmClient(runtime, scope)
  const [projects, repos] = await Promise.all([scm.projects(), scm.repos()])
  const names = homeProjectNames(projects, repos)
  const byId = new Map(repos.map((repo) => [repo.id, repo]))
  return projects.flatMap((project) =>
    project.lifecycle === 'archived'
      ? []
      : project.repoIds.flatMap((repoId) => {
          const remote = byId.get(repoId)?.remote
          if (!remote) return []
          return [
            {
              projectId: project.id,
              name: names.get(project.id) ?? remote.ownerPath,
              provider: remote.provider,
              host: remote.host,
              ownerPath: remote.ownerPath,
            },
          ]
        })
  )
}
