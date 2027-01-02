import { ApiClientError } from '@adea-ai/api-client'
import {
  octyProactiveKindOf,
  type AgentSummary,
  type ChannelSummary,
  type OpenedMessage,
} from '@adea-ai/types'
import type { AccountPeerLink } from '@adea-ai/workspace-ui/account-peer-link'
import { agentChatChannel } from '@adea-ai/workspace-ui/agent-view-surface'
import type { HomeUsage } from '@adea-ai/workspace-ui/home-widget-kit'
import {
  createMachineUsageReader,
  mergeMachineUsage,
  type UsagePeer,
} from '@adea-ai/workspace-ui/machine-usage'
import type { MachineUsage } from '@adea-ai/workspace-ui/platform'
import { nextTaskFollowUp, type TaskOverviewItem } from '@adea-ai/workspace-ui/task-overview-model'

import { limitUsage } from './home-data'
import { remoteClient } from './remote-client'
import { RemoteSignedOutError } from './remote-machines'
import { accountSettled } from './offline/account'
import { connectRemoteWorkspace } from './remote-relay'

/*
 * What Octy Home reads (adea#424), across every workspace the account can open. Each read is the
 * canonical one: the Tasks page's own reader, the agent list, the lead's own conversation and each
 * machine's own usage rows. Home keeps no copy of its own, and a widget links to the page that owns the record.
 */

type RemoteClient = ReturnType<typeof remoteClient>
type Workspace = Awaited<ReturnType<RemoteClient['listWorkspaces']>>[number]

const signedOut = (error: unknown) => error instanceof ApiClientError && error.status === 401
/** The account lost the workspace: nothing of it is missing. */
const lost = (error: unknown) =>
  error instanceof ApiClientError && (error.status === 403 || error.status === 404)

/** Runs a read, telling an ended session apart from any other failure. */
async function whileSignedIn<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read()
  } catch (error) {
    if (signedOut(error)) throw new RemoteSignedOutError('Signed out')
    throw error
  }
}

type WorkspacesFlight = Readonly<{
  client: RemoteClient
  promise: Promise<readonly Workspace[]>
}>
let workspacesFlight: WorkspacesFlight | undefined

/**
 * Home's simultaneous reads share one list request, but only within the
 * initiating synchronous burst. A later route read must not inherit a
 * departed route's pending workspace snapshot, even on the same client.
 */
function openWorkspaces(client: RemoteClient): Promise<readonly Workspace[]> {
  const existing = workspacesFlight
  if (existing?.client === client) return existing.promise
  let listed: ReturnType<RemoteClient['listWorkspaces']>
  try {
    listed = client.listWorkspaces()
  } catch (error) {
    listed = Promise.reject(error)
  }
  const promise = listed.then((workspaces) => {
    const open: Workspace[] = []
    const count = workspaces.length
    for (let index = 0; index < count; index += 1) {
      const workspace = workspaces[index]!
      if (!workspace.deletionPending) open.push(workspace)
    }
    return open
  })
  const flight: WorkspacesFlight = { client, promise }
  workspacesFlight = flight
  const settle = () => {
    if (workspacesFlight === flight) workspacesFlight = undefined
  }
  // A later turn belongs to a new read, not this pending result.
  queueMicrotask(settle)
  void promise.then(settle, settle)
  return promise
}

// An overview item's updatedAt never changes on the item object, so parsing it once is safe.
const taskUpdatedAt = new WeakMap<TaskOverviewItem, number>()
const updatedAtOf = (item: TaskOverviewItem): number => {
  const known = taskUpdatedAt.get(item)
  if (known !== undefined) return known
  const at = Date.parse(item.updatedAt)
  taskUpdatedAt.set(item, at)
  return at
}

type DayRange = Readonly<{ start: number; end: number; invalid: boolean }>
const localDay = (now: number): DayRange => {
  const current = new Date(now)
  if (Number.isNaN(current.getTime())) return { start: Number.NaN, end: Number.NaN, invalid: true }
  const start = new Date(current.getFullYear(), current.getMonth(), current.getDate()).getTime()
  const end = new Date(current.getFullYear(), current.getMonth(), current.getDate() + 1).getTime()
  return { start, end, invalid: false }
}
const sameDayRange = (left: DayRange, right: DayRange) =>
  left.invalid
    ? right.invalid
    : !right.invalid && left.start === right.start && left.end === right.end

/** The three figures of Task activity. Resolved counts what was completed today, not what was cancelled. */
type TaskActivity = { working: number; needsInput: number; resolvedToday: number }
type TaskActivityEntry = { now: number; day: DayRange; value: TaskActivity }
const taskActivityCache = new WeakMap<readonly TaskOverviewItem[], TaskActivityEntry>()

export function taskActivity(tasks: readonly TaskOverviewItem[], now: number): TaskActivity {
  const cached = taskActivityCache.get(tasks)
  if (cached?.now === now) return cached.value
  const day = localDay(now)
  if (cached && sameDayRange(cached.day, day)) {
    cached.now = now
    return cached.value
  }
  let working = 0
  let needsInput = 0
  let resolvedToday = 0
  const count = tasks.length
  for (let index = 0; index < count; index += 1) {
    const task = tasks[index]!
    const status = task.status
    if (status === 'working') working += 1
    else if (status === 'needs_input') needsInput += 1
    if (task.task.lifecycleState === 'completed') {
      const at = updatedAtOf(task)
      if (day.invalid ? Number.isNaN(at) : at >= day.start && at < day.end) resolvedToday += 1
    }
  }
  const value = { working, needsInput, resolvedToday }
  taskActivityCache.set(tasks, { now, day, value })
  return value
}

const waitingTasksCache = new WeakMap<readonly TaskOverviewItem[], readonly TaskOverviewItem[]>()

/** The tasks that wait on the person, longest wait first. */
export function waitingTasks(tasks: readonly TaskOverviewItem[]): readonly TaskOverviewItem[] {
  const cached = waitingTasksCache.get(tasks)
  if (cached) return cached
  const waiting: Array<{ task: TaskOverviewItem; at: number }> = []
  const count = tasks.length
  for (let index = 0; index < count; index += 1) {
    const task = tasks[index]!
    if (task.status === 'needs_input') waiting.push({ task, at: updatedAtOf(task) })
  }
  if (waiting.length > 1) waiting.sort((left, right) => left.at - right.at)
  const result: TaskOverviewItem[] = []
  for (let index = 0; index < waiting.length; index += 1) result.push(waiting[index]!.task)
  waitingTasksCache.set(tasks, result)
  return result
}

const busyAgentsCache = new WeakMap<
  readonly TaskOverviewItem[],
  ReadonlySet<TaskOverviewItem['task']['agentId']>
>()
const busyAgents = (tasks: readonly TaskOverviewItem[]) => {
  const cached = busyAgentsCache.get(tasks)
  if (cached) return cached
  const busy = new Set<TaskOverviewItem['task']['agentId']>()
  const count = tasks.length
  for (let index = 0; index < count; index += 1) {
    const task = tasks[index]!
    if (task.status === 'working') busy.add(task.task.agentId)
  }
  busyAgentsCache.set(tasks, busy)
  return busy
}

type AgentAvailability = {
  active: AgentSummary[]
  ready: AgentSummary[]
  working: AgentSummary[]
}
const availabilityCache = new WeakMap<
  readonly AgentSummary[],
  WeakMap<readonly TaskOverviewItem[], AgentAvailability>
>()

/** The agents a person can use, those that can start now, and those on a task. */
export function agentAvailability(
  agents: readonly AgentSummary[],
  tasks: readonly TaskOverviewItem[]
) {
  const byTasks = availabilityCache.get(agents)
  const cached = byTasks?.get(tasks)
  if (cached) return cached
  const busy = busyAgents(tasks)
  const active: AgentSummary[] = []
  const ready: AgentSummary[] = []
  const working: AgentSummary[] = []
  const count = agents.length
  for (let index = 0; index < count; index += 1) {
    const agent = agents[index]!
    if (agent.lifecycleState !== 'active' || (agent.external && agent.external.state !== 'ready'))
      continue
    active.push(agent)
    if (agent.profile.state === 'available') ready.push(agent)
    if (busy.has(agent.id)) working.push(agent)
  }
  const result = { active, ready, working }
  if (byTasks) byTasks.set(tasks, result)
  else availabilityCache.set(agents, new WeakMap([[tasks, result]]))
  return result
}

export type RemoteHomeCheck = Readonly<{ task: TaskOverviewItem; title: string; dueAt: string }>

const scheduledChecksCache = new WeakMap<readonly TaskOverviewItem[], readonly RemoteHomeCheck[]>()

/** The checks open tasks planned for later, soonest first. */
export function scheduledChecks(tasks: readonly TaskOverviewItem[]): readonly RemoteHomeCheck[] {
  const cached = scheduledChecksCache.get(tasks)
  if (cached) return cached
  const records: Array<{ check: RemoteHomeCheck; at: number }> = []
  const count = tasks.length
  for (let index = 0; index < count; index += 1) {
    const task = tasks[index]!
    if (task.status === 'resolved') continue
    const next = nextTaskFollowUp(task.task)
    if (!next) continue
    const check: RemoteHomeCheck = { task, title: next.title, dueAt: next.dueAt }
    records.push({ check, at: Date.parse(check.dueAt) })
  }
  if (records.length > 1) records.sort((left, right) => left.at - right.at)
  const result: RemoteHomeCheck[] = []
  for (let index = 0; index < records.length; index += 1) result.push(records[index]!.check)
  scheduledChecksCache.set(tasks, result)
  return result
}

/** Octy's latest brief: its opening words and the conversation it stands in. */
type RemoteBriefing = Readonly<{
  workspaceId: string
  channelId: string
  text: string
  createdAt: string
}>

/** `locked`: a brief may be there, but no machine has approved this browser to open it. */
export type RemoteBriefingRead =
  | Readonly<{ state: 'brief'; brief: RemoteBriefing }>
  | Readonly<{ state: 'none' | 'locked' }>

/** Messages in one read of the lead's conversation, looking for a brief. */
const BRIEF_MESSAGES = 50
/** A brief comes once a day: Home looks behind a page only while it reaches back less than one. */
const BRIEF_REACH_MS = 24 * 60 * 60_000
const BRIEF_PAGES = 6

/** Where an escaped character waits, in the private use area, while the marks around it go. */
const ESCAPED = 0xe000
const ESCAPED_MARK = /\\([!-/:-@[-`{-~])/g
const HEADING_LINE = /^\s*#/
const LIST_MARK = /^\s*[-*]\s+/
const LINK = /\[([^\]]+)\]\([^)]*\)/g
const MARKS = /[*_`]+/g
const RESTORE = /[\ue021-\ue07e]/g
const SPACE = /\s+/g
const NON_SPACE = /\S/

/** A brief's first words as one plain line: its headings and marks belong to the conversation. */
export function briefingText(body: string): string {
  const escaped = body.replace(ESCAPED_MARK, (_, mark: string) =>
    String.fromCharCode(ESCAPED + mark.charCodeAt(0))
  )
  const lines = escaped.split('\n')
  const kept: string[] = []
  const lineCount = lines.length
  for (let index = 0; index < lineCount; index += 1) {
    const line = lines[index]!
    const first = line.charCodeAt(0)
    if (first === 35) continue
    if (first === 45 || first === 42) {
      if (line.charCodeAt(1) === 32) {
        const third = line.charCodeAt(2)
        if (line.length === 2 || (third > 32 && third < 0x7f)) {
          kept.push(line.slice(2))
          continue
        }
      }
      const prefix = LIST_MARK.exec(line)
      kept.push(prefix ? line.slice(prefix[0].length) : line)
      continue
    }
    if (first <= 32 || first >= 0x80) {
      if (HEADING_LINE.test(line)) continue
      const prefix = LIST_MARK.exec(line)
      kept.push(prefix ? line.slice(prefix[0].length) : line)
      continue
    }
    kept.push(line)
  }
  return kept
    .join(' ')
    .replace(LINK, '$1')
    .replace(MARKS, '')
    .replace(RESTORE, (keptChar) => String.fromCharCode(keptChar.charCodeAt(0) - ESCAPED))
    .replace(SPACE, ' ')
    .trim()
}

const isBrief = (message: OpenedMessage) => {
  const sender = message.sender
  return (
    sender.kind === 'system' && octyProactiveKindOf(sender.systemId) === 'brief' && !message.deleted
  )
}

const hasBriefText = (text: string | undefined) => typeof text === 'string' && NON_SPACE.test(text)

/** The newest brief on a page of the lead's conversation that this browser can open. */
export function latestBrief(messages: readonly OpenedMessage[]): OpenedMessage | undefined {
  return messages.findLast((message) => isBrief(message) && hasBriefText(message.bodyText))
}

/** One reverse pass over a page: its newest openable brief and whether any brief was sealed. */
function scanBriefPage(messages: readonly OpenedMessage[]) {
  let unopened = false
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!
    if (!isBrief(message)) continue
    if (message.bodyText === undefined) {
      unopened = true
      continue
    }
    if (hasBriefText(message.bodyText)) return { brief: message, unopened }
  }
  return { brief: undefined, unopened }
}

/** The conversation's latest brief: a busy day can put it many messages back. */
async function readLatestBrief(
  client: RemoteClient,
  workspaceId: string,
  channelId: string
): Promise<OpenedMessage | undefined> {
  let unopened = false
  let before: number | undefined
  for (let pages = 0; pages < BRIEF_PAGES; pages += 1) {
    const page = await client.listMessages(workspaceId, channelId, {
      ...(before === undefined ? { tail: true } : { beforeSequence: before }),
      limit: BRIEF_MESSAGES,
    })
    const { brief, unopened: pageUnopened } = scanBriefPage(page.messages)
    if (brief) return brief
    unopened ||= pageUnopened
    before = page.nextBeforeSequence
    const oldest = Date.parse(page.messages[0]?.createdAt ?? '')
    if (before === undefined || !(Date.now() - oldest < BRIEF_REACH_MS)) break
  }
  if (unopened) throw new Error('Octy’s brief could not be opened')
  return undefined
}

type BriefCandidate = Readonly<{
  workspaceId: string
  channelId: string
  bodyText: string
  createdAt: string
}>

/** The newest brief, first in workspace order on a tie. Invalid dates keep the stable sort. */
function newestBrief(candidates: readonly BriefCandidate[]): BriefCandidate | undefined {
  let best: BriefCandidate | undefined
  let bestAt = 0
  let invalid = false
  const count = candidates.length
  for (let index = 0; index < count; index += 1) {
    const candidate = candidates[index]!
    const at = Date.parse(candidate.createdAt)
    if (Number.isNaN(at)) {
      invalid = true
      continue
    }
    if (!best || at > bestAt) {
      best = candidate
      bestAt = at
    }
  }
  if (!invalid) return best
  const sorted = candidates.map((candidate) => ({
    candidate,
    at: Date.parse(candidate.createdAt),
  }))
  sorted.sort((left, right) => right.at - left.at)
  return sorted[0]?.candidate
}

type BriefingFlight = Readonly<{
  client: RemoteClient
  promise: Promise<RemoteBriefingRead>
}>
let briefingFlight: BriefingFlight | undefined

/** The latest brief across the workspaces whose machine approved this browser. */
export function loadRemoteBriefing(): Promise<RemoteBriefingRead> {
  let client: RemoteClient
  try {
    client = remoteClient()
  } catch (error) {
    return whileSignedIn(() => Promise.reject(error))
  }
  const existing = briefingFlight
  if (existing?.client === client) return existing.promise
  const promise = whileSignedIn(async (): Promise<RemoteBriefingRead> => {
    const workspaces = await openWorkspaces(client)
    const failures: unknown[] = []
    const read = await Promise.all(
      workspaces.map(async (workspace): Promise<BriefCandidate | 'locked' | undefined> => {
        const access = await connectRemoteWorkspace(workspace).catch(() => 'no_machine' as const)
        if (access === 'needs_approval') return 'locked'
        try {
          const [agents, channels] = await Promise.all([
            client.listAgents(workspace.id),
            client.listChannels(workspace.id),
          ])
          const lead = agents.find((agent) => agent.isWorkspaceLead)
          const channel: ChannelSummary | undefined = lead && agentChatChannel(channels, lead.id)
          if (!channel) return undefined
          const brief = await readLatestBrief(client, workspace.id, channel.id)
          return brief
            ? {
                workspaceId: workspace.id,
                channelId: channel.id,
                bodyText: brief.bodyText!,
                createdAt: brief.createdAt,
              }
            : undefined
        } catch (error) {
          if (signedOut(error)) throw error
          failures.push(error)
          return undefined
        }
      })
    )
    const candidates: BriefCandidate[] = []
    let locked = false
    const readCount = read.length
    for (let index = 0; index < readCount; index += 1) {
      const entry = read[index]!
      if (entry === undefined) continue
      if (typeof entry === 'string') locked = true
      else candidates.push(entry)
    }
    const brief = newestBrief(candidates)
    if (brief)
      return {
        state: 'brief',
        brief: {
          workspaceId: brief.workspaceId,
          channelId: brief.channelId,
          text: briefingText(brief.bodyText),
          createdAt: brief.createdAt,
        },
      }
    if (locked) return { state: 'locked' }
    // "None yet" is only true when every conversation was read.
    if (failures.length > 0) throw failures[0]
    return { state: 'none' }
  })
  const flight: BriefingFlight = { client, promise }
  briefingFlight = flight
  const settle = () => {
    if (briefingFlight === flight) briefingFlight = undefined
  }
  // A later turn belongs to a new read, not this pending result.
  queueMicrotask(settle)
  void promise.then(settle, settle)
  return promise
}

/** One machine's usage rows on Home. `stale`: what it said last, not what holds now. */
export type RemoteMachineUsage = Readonly<{
  machineId: string
  name: string
  status: MachineUsage['status']
  observedAt?: string
  usage: readonly HomeUsage[]
}>

export type RemoteUsage = Readonly<{
  machines: readonly RemoteMachineUsage[]
  /** A workspace's machine has not approved this browser, so its usage stays there. */
  locked: boolean
}>

/** The machines' rows as Home draws them, each verified provider account once. */
export function remoteUsageRows(machines: readonly MachineUsage[], now: number) {
  const merged = mergeMachineUsage([], machines).machines
  const rows: RemoteMachineUsage[] = []
  const machineCount = merged.length
  for (let index = 0; index < machineCount; index += 1) {
    const machine = merged[index]!
    const usage = limitUsage(machine.accounts, now)
    const usageCount = usage.length
    for (let at = 0; at < usageCount; at += 1) {
      const row = usage[at]!
      // limitUsage builds fresh rows; name them in place instead of cloning each one.
      ;(row as { id: string }).id = `${machine.machineId}:${row.id}:${at}`
    }
    rows.push({
      machineId: machine.machineId,
      name: machine.name,
      status: machine.status,
      ...(machine.observedAt ? { observedAt: machine.observedAt } : {}),
      usage,
    })
  }
  return rows
}

const tightestUsageCache = new WeakMap<readonly RemoteMachineUsage[], HomeUsage | null>()

/** The account with the least left, which is the one to look at first. */
export function tightestUsage(machines: readonly RemoteMachineUsage[]): HomeUsage | undefined {
  const cached = tightestUsageCache.get(machines)
  if (cached !== undefined) return cached ?? undefined
  let best: HomeUsage | undefined
  let bestLeft = Number.POSITIVE_INFINITY
  const machineCount = machines.length
  for (let index = 0; index < machineCount; index += 1) {
    const usage = machines[index]!.usage
    const usageCount = usage.length
    for (let at = 0; at < usageCount; at += 1) {
      const row = usage[at]!
      const percentLeft = row.percentLeft
      if (percentLeft === undefined) continue
      if (best === undefined || percentLeft < bestLeft) {
        best = row
        bestLeft = percentLeft
      }
    }
  }
  tightestUsageCache.set(machines, best ?? null)
  return best
}

const readers = new Map<string, ReturnType<typeof createMachineUsageReader>>()

/** One workspace's usage reader, over this browser's sealed route to its machines. */
function usageReader(workspaceId: string) {
  const existing = readers.get(workspaceId)
  if (existing) return existing
  let link: Promise<AccountPeerLink> | undefined
  const open = () => {
    link ??= Promise.all([import('@adea-ai/workspace-ui/machine-relay'), accountSettled()]).then(
      ([{ createAccountPeerLink }]) =>
        createAccountPeerLink({ client: remoteClient(), workspaceId })
    )
    link.catch(() => (link = undefined))
    return link
  }
  const ask = async (machineId: string, operation: 'peer.hello' | 'peer.usage.limits') => {
    const answer = await (await open()).send(machineId, { v: 1, operation, body: {} })
    const { unwrapPeerAnswer } = await import('@adea-ai/types/peer-dev-answer')
    return unwrapPeerAnswer(answer, operation, machineId)
  }
  const reader = createMachineUsageReader({
    list: async () => {
      const { parsePeerHello } = await import('@adea-ai/types/peer-dev')
      return Promise.all(
        (await (await open()).machines()).map(async (machine): Promise<UsagePeer> => {
          const hello =
            machine.state === 'online'
              ? await ask(machine.machineId, 'peer.hello')
                  .then(parsePeerHello)
                  .catch(() => undefined)
              : undefined
          return {
            machineId: machine.machineId,
            name: machine.name,
            grant: 'live',
            state: hello ? 'reachable' : 'unreachable',
            ...(hello?.usageLimits ? { usageLimits: true } : {}),
          }
        })
      )
    },
    ask: (machineId) => ask(machineId, 'peer.usage.limits'),
  })
  readers.set(workspaceId, reader)
  return reader
}

type UsageFlight = Readonly<{
  client: RemoteClient
  promise: Promise<RemoteUsage>
}>
let usageFlight: UsageFlight | undefined

/** Usage from every machine that approved this browser, as each machine reads its own sign-ins. */
export function loadRemoteUsage(): Promise<RemoteUsage> {
  let client: RemoteClient
  try {
    client = remoteClient()
  } catch (error) {
    return whileSignedIn(() => Promise.reject(error))
  }
  const existing = usageFlight
  if (existing?.client === client) return existing.promise
  const promise = whileSignedIn(async (): Promise<RemoteUsage> => {
    const workspaces = await openWorkspaces(client)
    let locked = false
    const failures: unknown[] = []
    const read = await Promise.all(
      workspaces.map(async (workspace): Promise<readonly MachineUsage[]> => {
        const access = await connectRemoteWorkspace(workspace).catch((error: unknown) => {
          if (!lost(error)) failures.push(error)
          return 'no_machine' as const
        })
        if (access === 'needs_approval') locked = true
        if (access !== 'connected') return []
        return usageReader(workspace.id)().catch((error: unknown) => {
          failures.push(error)
          return []
        })
      })
    )
    const machines = remoteUsageRows(read.flat(), Date.now())
    if (machines.length === 0 && !locked && failures.length > 0) throw failures[0]
    return { machines, locked }
  })
  const flight: UsageFlight = { client, promise }
  usageFlight = flight
  const settle = () => {
    if (usageFlight === flight) usageFlight = undefined
  }
  // A later turn belongs to a new read, not this pending result.
  queueMicrotask(settle)
  void promise.then(settle, settle)
  return promise
}
