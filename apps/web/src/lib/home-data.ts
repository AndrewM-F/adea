/*
 * Home's host-side adapters: turn the app's own stores (relay approvals, Cortana
 * memory proposals, Kanban tasks) and the Dev snapshot into the Home view's
 * `HomeData`, and route Home's answers and clicks back to the same actions the
 * rest of the app uses. Pure, so each widget's shaping is tested here.
 */
import {
  sortTaskOverview,
  TASK_OVERVIEW_STATUS_LABELS,
  taskOverviewItem,
  type TaskOverviewItem,
  type TaskOverviewStatus,
} from '@adea-ai/workspace-ui/task-overview-model'
import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { TaskSummary } from '@adea-ai/types'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import type { HomeDevAttention, HomeDevSnapshot } from '@adea-ai/dev-view/home-sources'

export type { HomeDevSnapshot }

let homeSources: Promise<typeof import('@adea-ai/dev-view/home-sources')> | undefined
/** The Dev-side sources' module. One that did not load is not kept: the next read loads it again. */
const loadHomeSources = () =>
  (homeSources ??= import('@adea-ai/dev-view/home-sources').catch((error: unknown) => {
    homeSources = undefined
    throw error
  }))

/**
 * Reads the Dev-side Home sources. The Dev package loads lazily, on Home's
 * first read: the workspace navigation keeps Dev View behind its dynamic
 * boundary and never imports it statically.
 */
export async function readHomeDev(
  runtime: DevRuntimeService,
  options: {
    attentionOnly?: boolean
    /** Whether the caller stopped waiting: a read that has not started then never does. */
    cancelled?: () => boolean
    onSessions?: (snapshot: HomeDevSnapshot) => void
    projectName?: (projectId: string) => string | undefined
  } = {}
): Promise<HomeDevSnapshot | undefined> {
  const sources = loadHomeSources()
  // Awaited below: a failure while the runtime starts is not an unhandled one.
  sources.catch(() => undefined)
  // Home can open before the shell has said whose data this is. A read then finds nothing, which
  // Home would show as nothing running until the next poll.
  await runtime.ready?.catch(() => undefined)
  if (options.cancelled?.()) return undefined
  return (await sources).readHomeDevSources(runtime, options)
}

/** Answers a harness permission request from Needs you, through the same lazy Dev package. */
export async function answerHomeDevApproval(
  runtime: DevRuntimeService,
  item: HomeDevAttention,
  decision: 'approved' | 'denied'
): Promise<void> {
  return (await loadHomeSources()).answerHomeHarnessApproval(runtime, item, decision)
}
import type { HomeApproval, HomeData, HomeRow, HomeUsage } from '@adea-ai/workspace-ui/home-view'
import type { CortanaProposalView } from '@adea-ai/workspace-ui/cortana-add-on'
import {
  formatUsageBalance,
  tightestUsageWindow,
  type RelayApprovalRequest,
  type SpendAlertNotice,
  type UsageLimitAccount,
} from '@adea-ai/workspace-ui/platform'
import {
  isLeadApprovalId,
  leadApprovalId,
  leadApprovalOf,
  leadApprovalItems,
  type HomeLeadApproval,
  type HomeLeadWait,
} from './home-lead'

export type HomeAnswer =
  | Readonly<{ kind: 'relay'; requestId: string; approve: boolean }>
  | Readonly<{ kind: 'lead'; approval: HomeLeadApproval; decision: 'approve' | 'deny' }>
  | Readonly<{ kind: 'memory'; proposalId: string; decision: 'approved' | 'rejected' }>
  | Readonly<{
      kind: 'agent-memory'
      agentId: string
      entryId: string
      expectedRevision: number
      decision: 'accept' | 'reject'
    }>
  | Readonly<{ kind: 'harness'; item: HomeDevAttention; decision: 'approved' | 'denied' }>

export type HomeOpen =
  | Readonly<{
      kind: 'session'
      runtimeSessionId: string
      projectId?: string
      /** The terminal whose program waits for the person: its pane takes focus. */
      terminalId?: string
      /** What waits shows only in the session's chat (its agent runs in no terminal). */
      chat?: true
    }>
  | Readonly<{ kind: 'url'; url: string }>
  /** Opens in Source control; `url` is the forge page, for when Source control is off the rail. */
  | Readonly<{ kind: 'pull-request'; pullRequestId: string; url?: string }>
  | Readonly<{ kind: 'task'; taskId: string }>
  | Readonly<{ kind: 'tasks' }>
  | Readonly<{ kind: 'machines' }>
  | Readonly<{ kind: 'channel'; channelId: string }>

const RELAY = 'relay:'
const MACHINE = 'machine:'
const MEMORY = 'memory:'
/** A fact an Agent proposed to remember about the person (adea#440): `agent-memory:<agent>:<id>:<rev>`. */
const AGENT_MEMORY = 'agent-memory:'
const SESSION = 'session:'
/** A harness permission request (the Dev package's Needs you items name it the same way). */
const HARNESS_APPROVAL = 'harness-approval:'

const APPROVE_DENY = [
  { id: 'approve', label: 'Approve', primary: true },
  { id: 'deny', label: 'Deny' },
] as const

/** Machine requests open their code comparison; sessions and members can answer here. */
export function relayApprovalItems(requests: readonly RelayApprovalRequest[]): HomeApproval[] {
  return requests.map((request) => ({
    id: `${request.kind === 'device' ? MACHINE : RELAY}${request.requestId}`,
    who: request.isSelf ? 'You' : request.memberName,
    title: request.label,
    need: 'Approval',
    since: request.requestedAt,
    detail:
      request.kind === 'device'
        ? 'Compare the code in Machines settings'
        : request.access === 'content'
          ? 'Wants to read content'
          : request.access === 'own'
            ? 'Wants to run commands on their own computers'
            : 'Wants to run commands',
    choices: request.kind === 'device' ? [] : [...APPROVE_DENY],
  }))
}

/** Cortana memories waiting for the owner's Save or Reject. */
export function memoryProposalItems(views: readonly CortanaProposalView[]): HomeApproval[] {
  return views
    .filter((view) => view.record.state.state === 'pending_approval')
    .map((view) => ({
      id: `${MEMORY}${view.record.proposal.proposal_id}`,
      who: 'Cortana',
      title: view.record.proposal.title,
      detail: 'Memory to review',
      need: 'Review',
      choices: [
        { id: 'approved', label: 'Save', primary: true },
        { id: 'rejected', label: 'Reject' },
      ],
    }))
}

/** One Agent's proposal, with where it came from, as Home shows it. */
export type HomeAgentMemoryProposal = Readonly<{
  agentId: string
  agentName: string
  entry: Readonly<{
    id: string
    text: string
    revision?: number
    unreadable?: boolean
    source?: Readonly<{ channelId?: string }>
  }>
}>

/**
 * What these Agents proposed to remember, one request each. An Agent whose read failed keeps what
 * it last proposed (`shown`, asked once its read is back).
 */
export async function readAgentProposals(
  client: Pick<AgentHqApiClient, 'listAgentMemory'>,
  workspaceId: string,
  agents: readonly Readonly<{ id: string; name: string }>[],
  shown: () => readonly HomeAgentMemoryProposal[]
): Promise<HomeAgentMemoryProposal[]> {
  const found = await Promise.all(
    agents.map(({ id: agentId, name: agentName }) =>
      client.listAgentMemory(workspaceId, agentId).then(
        (memory) => (memory.proposals ?? []).map((entry) => ({ agentId, agentName, entry })),
        () => shown().filter((proposal) => proposal.agentId === agentId)
      )
    )
  )
  return found.flat()
}

/** Facts an Agent proposed to remember, waiting for the person's Save or Reject. */
function agentMemoryProposalItems(proposals: readonly HomeAgentMemoryProposal[]): HomeApproval[] {
  return proposals.flatMap(({ agentId, agentName, entry }) =>
    entry.revision === undefined
      ? []
      : [
          {
            id: `${AGENT_MEMORY}${agentId}:${entry.id}:${entry.revision}`,
            who: agentName,
            title: entry.unreadable ? 'Memory to review' : entry.text,
            detail: 'Memory to review',
            need: 'Review',
            // Text this device cannot read is only ever rejected here, never saved unseen.
            choices: entry.unreadable
              ? [{ id: 'reject', label: 'Reject' }]
              : [
                  { id: 'accept', label: 'Save', primary: true },
                  { id: 'reject', label: 'Reject' },
                ],
          },
        ]
  )
}

/** The parts of an Agent memory item's id, or undefined for any other id. */
function agentMemoryRef(approvalId: string) {
  if (!approvalId.startsWith(AGENT_MEMORY)) return undefined
  const [agentId, entryId, revision] = approvalId.slice(AGENT_MEMORY.length).split(':')
  const expectedRevision = Number(revision)
  return agentId && entryId && Number.isSafeInteger(expectedRevision) && expectedRevision >= 1
    ? { agentId, entryId, expectedRevision }
    : undefined
}

const TASK_TONES: Readonly<Record<TaskOverviewStatus, NonNullable<HomeRow['tone']>>> = {
  needs_input: 'warning',
  ready_for_review: 'success',
  working: 'accent',
  on_hold: 'neutral',
  resolved: 'neutral',
}

/** What this window's runner says about a task: a run that stopped waits for the person. */
type TaskNote = (taskId: string) => NonNullable<Parameters<typeof taskOverviewItem>[1]>['note']

type OpenTaskRowsEntry = Readonly<{
  items: readonly TaskOverviewItem[]
  notes: readonly (ReturnType<TaskNote> | undefined)[]
  waiting: readonly boolean[]
  rows: HomeRow[]
}>

/** Home's task rows over the previous projection of the same list, across unchanged polls. */
const openTaskRowsCache = new WeakMap<readonly TaskSummary[], OpenTaskRowsEntry>()

/** Tasks: the open ones, worded and ordered as the Tasks list has them (task-overview-model). */
export function openTaskRows(
  tasks: readonly TaskSummary[],
  noteOf?: TaskNote,
  /** The conversations whose lead turn waits on the person: their tasks do too. */
  waiting: ReadonlySet<string> = new Set()
): HomeRow[] {
  // Polls that leave the task list, its notes and the waiting conversations unchanged (the Dev and
  // usage polls do, every 30 s) reuse the previous rows instead of projecting and sorting every Task
  // again. A task's overview update text is not in a HomeRow, so a scheduled follow-up's changing
  // age needs no projection; every field a row reads comes from the immutable Task record.
  const cached = openTaskRowsCache.get(tasks)
  if (cached && cached.items.length === tasks.length) {
    let unchanged = true
    for (let index = 0; index < tasks.length; index++) {
      const task = tasks[index]!
      if (
        cached.items[index]!.task !== task ||
        cached.notes[index] !== noteOf?.(task.id) ||
        cached.waiting[index] !== waiting.has(task.conversation.channelId ?? '')
      ) {
        unchanged = false
        break
      }
    }
    if (unchanged) return cached.rows
  }
  const items: TaskOverviewItem[] = []
  const notes: (ReturnType<TaskNote> | undefined)[] = []
  const waitingFlags: boolean[] = []
  // Home lists only the open tasks: resolved ones are left out before the priority sort rather
  // than sorted and dropped.
  const open: TaskOverviewItem[] = []
  for (let index = 0; index < tasks.length; index++) {
    const task = tasks[index]!
    const note = noteOf?.(task.id)
    const isWaiting = waiting.has(task.conversation.channelId ?? '')
    notes.push(note)
    waitingFlags.push(isWaiting)
    let item: TaskOverviewItem | undefined
    if (
      cached &&
      cached.items[index]?.task === task &&
      cached.notes[index] === note &&
      cached.waiting[index] === isWaiting
    )
      item = cached.items[index]
    item ??= taskOverviewItem(task, {
      ...(note ? { note } : {}),
      ...(isWaiting ? { turn: 'awaiting_input' } : {}),
    })
    items.push(item)
    if (item.status !== 'resolved') open.push(item)
  }
  const rows = sortTaskOverview(open, 'priority').map(({ id, title, status }) => ({
    id,
    title,
    status: TASK_OVERVIEW_STATUS_LABELS[status],
    tone: TASK_TONES[status],
  }))
  openTaskRowsCache.set(tasks, { items, notes, waiting: waitingFlags, rows })
  return rows
}

const usd = (micro: number) => `$${(micro / 1_000_000).toFixed(2)}`

/**
 * This Mac's Pi host spend cap, the one provider limit the app knows: what is
 * left of the cap after what providers charged and what running turns hold.
 * The host reports it once spending reaches the alert line.
 */
export function spendCapUsage(notice: SpendAlertNotice | undefined): HomeUsage | undefined {
  if (!notice || notice.capMicrounits <= 0) return undefined
  const used = notice.spentMicrounits + notice.heldMicrounits
  const left = Math.max(0, Math.min(1, 1 - used / notice.capMicrounits))
  return {
    id: 'pi-spend-cap',
    label: 'Pi · spend cap',
    percentLeft: Math.round(left * 100),
    resets: `${usd(notice.spentMicrounits)} of ${usd(notice.capMicrounits)} spent`,
  }
}

function resetText(at: string | undefined, now: number): string | undefined {
  if (!at) return undefined
  const ms = Date.parse(at) - now
  if (!Number.isFinite(ms)) return undefined
  if (ms <= 0) return 'resets now'
  const minutes = Math.max(1, Math.round(ms / 60_000))
  if (minutes < 60) return `resets in ${minutes} min`
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return `resets in ${hours} h${minutes % 60 ? ` ${minutes % 60} min` : ''}`
  return `resets in ${Math.round(hours / 24)} days`
}

/** How old a reading is, for the tooltip: "read 3 h ago". */
function readAgo(at: string | undefined, now: number): string | undefined {
  if (!at) return undefined
  const ms = now - Date.parse(at)
  if (!Number.isFinite(ms)) return undefined
  const minutes = Math.max(1, Math.round(ms / 60_000))
  if (minutes < 60) return `read ${minutes} min ago`
  const hours = Math.round(minutes / 60)
  return hours < 48 ? `read ${hours} h ago` : `read ${Math.round(hours / 24)} days ago`
}

/**
 * Usage left per connected subscription: one entry per provider, showing its tightest window
 * ("Claude · week" when the week has less left than the 5-hour session). Every window is in the
 * tooltip. A subscription whose latest read failed keeps its last good figures, with their age in
 * the tooltip; accounts that are off, signed out or never read are left out (Settings › Providers
 * says why).
 */
export function limitUsage(
  accounts: readonly UsageLimitAccount[] | undefined,
  now = Date.now()
): HomeUsage[] {
  const rows: HomeUsage[] = []
  for (const account of accounts ?? []) {
    if (!account.connected) continue
    // The same provider account (proven by its own ids) signed in twice is counted once.
    if (account.sameAccountAs) continue
    if (account.state !== 'ok' && !account.stale) continue
    const tightest = tightestUsageWindow(account.windows)
    const balance = account.balance
    if (!tightest && !balance) continue
    const details = account.windows.map((window) =>
      [
        `${window.label} ${Math.round(100 - window.usedPercent)}% left`,
        resetText(window.resetsAt, now),
      ]
        .filter(Boolean)
        .join(', ')
    )
    const balanceText = balance ? formatUsageBalance(balance) : undefined
    const balanceDetail =
      balance && balanceText
        ? balance.limit !== undefined && balance.limit > 0
          ? `${balanceText} of ${formatUsageBalance({ remaining: balance.limit, currency: balance.currency })} left`
          : `${balanceText} left`
        : undefined
    // The provider names the ring ("Claude week"); the plan goes in the tooltip, since a gauge
    // label would show "Max week" in place of the provider.
    const name = account.profileLabel ? `${account.label} (${account.profileLabel})` : account.label
    rows.push({
      id: account.profileId
        ? `limit:${account.provider}:${account.profileId}`
        : `limit:${account.provider}`,
      ...(account.kind ? { kind: account.kind } : {}),
      ...(account.family ? { family: account.family } : {}),
      label: tightest ? `${name} · ${tightest.label}` : name,
      ...(tightest ? { percentLeft: Math.round(100 - tightest.usedPercent) } : {}),
      ...(balanceText ? { balanceLabel: balanceText } : {}),
      resets: [
        account.plan,
        balanceDetail,
        ...details,
        account.stale ? readAgo(account.fetchedAt, now) : undefined,
      ]
        .filter(Boolean)
        .join(' · '),
    })
  }
  return rows
}

/**
 * A sessions read laid over what is shown. A source that could not be read is absent from it and
 * keeps its last rows: one failed read does not empty Home or put the notifications' dot out.
 * `attentionOnly` (Home closed) takes only Needs you; what Home showed last stays until it opens.
 */
export function mergeHomeDev(
  shown: HomeDevSnapshot | undefined,
  read: HomeDevSnapshot,
  attentionOnly: boolean
): HomeDevSnapshot {
  if (!shown) return read
  const rows = attentionOnly ? shown : read
  const pullRequests =
    rows.pullRequests?.state === 'unread' && !rows.pullRequests.othersRead
      ? undefined
      : rows.pullRequests
  return {
    running: rows.running ?? shown.running,
    recent: rows.recent ?? shown.recent,
    attention: read.attention ?? shown.attention,
    pullRequests: pullRequests ?? shown.pullRequests ?? rows.pullRequests,
    ...(read.sessionsFailed ? { sessionsFailed: true } : {}),
    targets: new Map([...shown.targets, ...read.targets]),
  }
}

/** Everything Home shows, from the live sources; a missing source keeps its widget's empty state. */
export function homeData(sources: {
  dev?: HomeDevSnapshot
  relay?: readonly RelayApprovalRequest[]
  memories?: readonly CortanaProposalView[]
  /** What the person's own Agents proposed to remember about them (adea#440). */
  agentMemories?: readonly HomeAgentMemoryProposal[]
  tasks?: readonly TaskSummary[]
  /** The last read of the tasks failed. */
  tasksFailed?: boolean
  taskNote?: TaskNote
  lead?: readonly HomeLeadWait[]
  /** The lead approvals have not been read, and the last try failed. */
  leadFailed?: boolean
  spend?: SpendAlertNotice
  /**
   * The subscriptions' plan usage (desktop); undefined where the host cannot read it, `failed` when
   * its first read did not succeed.
   */
  limits?: readonly UsageLimitAccount[] | 'failed'
  now?: number
  /**
   * Whether the person already saw a session's wait in Dev view (focused its agent pane). Such a
   * wait leaves Needs you as it leaves the session's dots, until the session waits again; a
   * permission request answerable here stays until it is answered.
   */
  seen?: (runtimeSessionId: string) => boolean
  /** The Needs you items answered here, off the list whatever a read under way still says. */
  answered?: ReadonlySet<string>
}): HomeData {
  const cap = spendCapUsage(sources.spend)
  const accounts = sources.limits === 'failed' ? undefined : sources.limits
  const usage = [...limitUsage(accounts, sources.now), ...(cap ? [cap] : [])]
  // A connected subscription with no figures: its own read failed, or its sign-in ran out.
  const usageUnread =
    sources.limits === 'failed' ||
    accounts?.some(({ connected, state }) => connected && state !== 'off' && state !== 'missing')
  const dev = sources.dev
  // A harness permission request is answered in place; other sessions open where they wait.
  const attention: HomeApproval[] = (dev?.attention ?? [])
    .filter((item) => item.approval !== undefined || sources.seen?.(item.runtimeSessionId) !== true)
    .map((item) => ({
      id: item.id,
      who: item.who,
      title: item.title,
      detail: item.detail,
      ...(item.need ? { need: item.need } : {}),
      ...(item.since ? { since: item.since } : {}),
      ...(item.harnessId ? { harnessId: item.harnessId } : {}),
      choices: item.approval ? [...APPROVE_DENY] : [],
    }))
  return {
    approvals: [
      ...leadApprovalItems(sources.lead ?? []),
      ...relayApprovalItems(sources.relay ?? []),
      ...memoryProposalItems(sources.memories ?? []),
      ...agentMemoryProposalItems(sources.agentMemories ?? []),
      ...attention,
    ].filter((item) => sources.answered?.has(item.id) !== true),
    ...(sources.leadFailed || (dev?.sessionsFailed && !dev.attention)
      ? { needsYouUnavailable: true }
      : {}),
    running: dev?.running,
    recent: dev?.recent,
    ...(dev?.sessionsFailed && !dev.running ? { sessionsUnavailable: true } : {}),
    pullRequests: dev?.pullRequests?.state === 'connected' ? dev.pullRequests.rows : undefined,
    ...(sources.tasksFailed && !sources.tasks ? { tasksUnavailable: true } : {}),
    pullRequestsDisconnected: dev?.pullRequests?.state === 'disconnected',
    ...(dev?.pullRequests?.state === 'unread' ? { pullRequestsUnavailable: true } : {}),
    usage: usage.length > 0 ? usage : undefined,
    ...(usage.length === 0 && usageUnread ? { usageUnavailable: true } : {}),
    tasks: sources.tasks
      ? openTaskRows(
          sources.tasks,
          sources.taskNote,
          new Set(sources.lead?.map((wait) => wait.channelId))
        )
      : undefined,
  }
}

type WaitingSince = Readonly<{ since: string | undefined; at: number }>
const parsedWaitingSince = new WeakMap<HomeApproval, WaitingSince>()

/** Each item's `since` is parsed once, not twice per comparison in every sort. */
function waitingSince(item: HomeApproval): number {
  const since = item.since
  const cached = parsedWaitingSince.get(item)
  if (cached !== undefined && cached.since === since) return cached.at
  const at = Date.parse(since ?? '') || 0
  parsedWaitingSince.set(item, { since, at })
  return at
}

/** Needs you's order, by the age it draws; items of one age keep the order they came in. */
export function newestFirst(items: readonly HomeApproval[]): HomeApproval[] {
  const order = items.map((item) => ({ item, since: waitingSince(item) }))
  order.sort((a, b) => b.since - a.since)
  return order.map(({ item }) => item)
}

/**
 * Stamps each Needs you item with when it started waiting: its own time when the source has one
 * (a relay request), otherwise when this window first saw it, kept in `firstSeen` across reads.
 * Items that are gone are forgotten, so one that comes back later counts from then; one that is
 * off the list because it was `answered` keeps its time, for when the answer fails. Newest first.
 */
export function stampNeedsYou(
  items: readonly HomeApproval[],
  firstSeen: Map<string, string>,
  now = Date.now(),
  answered?: ReadonlySet<string>
): HomeApproval[] {
  const live = new Set(items.map((item) => item.id))
  for (const id of firstSeen.keys()) if (!live.has(id) && !answered?.has(id)) firstSeen.delete(id)
  let at: string | undefined
  const stamped = items.map((item) => {
    if (item.since) return item
    let since = firstSeen.get(item.id)
    if (!since) {
      since = at ??= new Date(now).toISOString()
      firstSeen.set(item.id, since)
    }
    return { ...item, since }
  })
  return newestFirst(stamped)
}

/** What an inline answer on Needs you does, or undefined for items that only open. */
export function homeAnswer(
  approvalId: string,
  choiceId: string,
  lead: readonly HomeLeadWait[] = [],
  dev?: HomeDevSnapshot
): HomeAnswer | undefined {
  if (approvalId.startsWith(HARNESS_APPROVAL)) {
    const item = dev?.attention?.find((candidate) => candidate.id === approvalId)
    return item?.approval && (choiceId === 'approve' || choiceId === 'deny')
      ? { kind: 'harness', item, decision: choiceId === 'approve' ? 'approved' : 'denied' }
      : undefined
  }
  if (isLeadApprovalId(approvalId)) {
    const approval = leadApprovalOf(lead, approvalId)
    return approval && (choiceId === 'approve' || choiceId === 'deny')
      ? { kind: 'lead', approval, decision: choiceId }
      : undefined
  }
  if (approvalId.startsWith(RELAY))
    return {
      kind: 'relay',
      requestId: approvalId.slice(RELAY.length),
      approve: choiceId === 'approve',
    }
  const memoryRef = agentMemoryRef(approvalId)
  if (memoryRef)
    return choiceId === 'accept' || choiceId === 'reject'
      ? { kind: 'agent-memory', ...memoryRef, decision: choiceId }
      : undefined
  if (approvalId.startsWith(MEMORY) && (choiceId === 'approved' || choiceId === 'rejected'))
    return { kind: 'memory', proposalId: approvalId.slice(MEMORY.length), decision: choiceId }
  return undefined
}

/** Where clicking a Needs you item goes. */
export function homeApprovalOpen(
  approvalId: string,
  dev: HomeDevSnapshot | undefined,
  lead: readonly HomeLeadWait[] = [],
  agentMemories: readonly HomeAgentMemoryProposal[] = []
): HomeOpen | undefined {
  if (isLeadApprovalId(approvalId)) {
    const approval = lead.find((candidate) => leadApprovalId(candidate) === approvalId)
    return approval ? { kind: 'channel', channelId: approval.channelId } : undefined
  }
  if (approvalId.startsWith(HARNESS_APPROVAL)) {
    const item = dev?.attention?.find((candidate) => candidate.id === approvalId)
    return item
      ? {
          kind: 'session',
          runtimeSessionId: item.runtimeSessionId,
          ...(item.projectId ? { projectId: item.projectId } : {}),
          ...(item.terminalId ? { terminalId: item.terminalId } : {}),
          ...(item.chat ? { chat: true as const } : {}),
        }
      : undefined
  }
  if (approvalId.startsWith(SESSION)) {
    const runtimeSessionId = approvalId.slice(SESSION.length)
    const target = dev?.targets.get(runtimeSessionId)
    // The pane that waits: the terminal its program reported from, when it is a terminal program.
    const waiting = dev?.attention?.find((candidate) => candidate.id === approvalId)
    return {
      kind: 'session',
      runtimeSessionId,
      ...(target?.kind === 'session' && target.projectId ? { projectId: target.projectId } : {}),
      ...(waiting?.terminalId ? { terminalId: waiting.terminalId } : {}),
      ...(waiting?.chat ? { chat: true as const } : {}),
    }
  }
  if (approvalId.startsWith(MACHINE)) return { kind: 'machines' }
  // An Agent's proposal opens the chat it came from, where its card waits; else the Agent view.
  if (approvalId.startsWith(AGENT_MEMORY)) {
    const ref = agentMemoryRef(approvalId)
    const channelId = ref
      ? agentMemories.find((proposal) => proposal.entry.id === ref.entryId)?.entry.source?.channelId
      : undefined
    return channelId ? { kind: 'channel', channelId } : { kind: 'tasks' }
  }
  // Relay and memory requests are answered in the Agent view's Tasks sidebar.
  if (approvalId.startsWith(RELAY) || approvalId.startsWith(MEMORY)) return { kind: 'tasks' }
  return undefined
}

/** Where clicking a widget row goes. */
export function homeRowOpen(
  widget: string,
  rowId: string,
  dev: HomeDevSnapshot | undefined
): HomeOpen | undefined {
  if (widget === 'tasks') return { kind: 'task', taskId: rowId }
  const target = dev?.targets.get(rowId)
  if (widget === 'pull-requests')
    return {
      kind: 'pull-request',
      pullRequestId: rowId,
      ...(target?.kind === 'url' ? { url: target.url } : {}),
    }
  if (!target)
    return widget === 'running' || widget === 'recent'
      ? { kind: 'session', runtimeSessionId: rowId }
      : undefined
  return target.kind === 'url'
    ? { kind: 'url', url: target.url }
    : {
        kind: 'session',
        runtimeSessionId: target.runtimeSessionId,
        ...(target.projectId ? { projectId: target.projectId } : {}),
      }
}
