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

type Workspace = Awaited<ReturnType<ReturnType<typeof remoteClient>['listWorkspaces']>>[number]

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

async function openWorkspaces(): Promise<readonly Workspace[]> {
  return (await remoteClient().listWorkspaces()).filter((workspace) => !workspace.deletionPending)
}

const sameDay = (iso: string, now: number) =>
  new Date(iso).toDateString() === new Date(now).toDateString()

/** The three figures of Task activity. Resolved counts what was completed today, not what was cancelled. */
export function taskActivity(tasks: readonly TaskOverviewItem[], now: number) {
  return {
    working: tasks.filter((task) => task.status === 'working').length,
    needsInput: tasks.filter((task) => task.status === 'needs_input').length,
    resolvedToday: tasks.filter(
      (task) => task.task.lifecycleState === 'completed' && sameDay(task.updatedAt, now)
    ).length,
  }
}

/** The tasks that wait on the person, longest wait first. */
export function waitingTasks(tasks: readonly TaskOverviewItem[]): readonly TaskOverviewItem[] {
  return tasks
    .filter((task) => task.status === 'needs_input')
    .toSorted((left, right) => Date.parse(left.updatedAt) - Date.parse(right.updatedAt))
}

/** The agents a person can use, those that can start now, and those on a task. */
export function agentAvailability(
  agents: readonly AgentSummary[],
  tasks: readonly TaskOverviewItem[]
) {
  const active = agents.filter(
    (agent) =>
      agent.lifecycleState === 'active' && (!agent.external || agent.external.state === 'ready')
  )
  const busy = new Set(
    tasks.filter((task) => task.status === 'working').map((task) => task.task.agentId)
  )
  return {
    active,
    ready: active.filter((agent) => agent.profile.state === 'available'),
    working: active.filter((agent) => busy.has(agent.id)),
  }
}

export type RemoteHomeCheck = Readonly<{ task: TaskOverviewItem; title: string; dueAt: string }>

/** The checks open tasks planned for later, soonest first. */
export function scheduledChecks(tasks: readonly TaskOverviewItem[]): readonly RemoteHomeCheck[] {
  return tasks
    .flatMap((task) => {
      const next = task.status === 'resolved' ? undefined : nextTaskFollowUp(task.task)
      return next ? [{ task, title: next.title, dueAt: next.dueAt }] : []
    })
    .toSorted((left, right) => Date.parse(left.dueAt) - Date.parse(right.dueAt))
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

/** A brief's first words as one plain line: its headings and marks belong to the conversation. */
export function briefingText(body: string): string {
  return body
    .replace(/\\([!-/:-@[-`{-~])/g, (_, mark: string) =>
      String.fromCharCode(ESCAPED + mark.charCodeAt(0))
    )
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .map((line) => line.replace(/^\s*[-*]\s+/, ''))
    .join(' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_`]+/g, '')
    .replace(/[\ue021-\ue07e]/g, (kept) => String.fromCharCode(kept.charCodeAt(0) - ESCAPED))
    .replace(/\s+/g, ' ')
    .trim()
}

const isBrief = (message: OpenedMessage) =>
  message.sender.kind === 'system' &&
  octyProactiveKindOf(message.sender.systemId) === 'brief' &&
  !message.deleted

/** The newest brief on a page of the lead's conversation that this browser can open. */
export function latestBrief(messages: readonly OpenedMessage[]): OpenedMessage | undefined {
  return messages.findLast((message) => isBrief(message) && Boolean(message.bodyText?.trim()))
}

/** The conversation's latest brief: a busy day can put it many messages back. */
async function readLatestBrief(
  workspaceId: string,
  channelId: string
): Promise<OpenedMessage | undefined> {
  const client = remoteClient()
  let unopened = false
  let before: number | undefined
  for (let pages = 0; pages < BRIEF_PAGES; pages += 1) {
    const page = await client.listMessages(workspaceId, channelId, {
      ...(before === undefined ? { tail: true } : { beforeSequence: before }),
      limit: BRIEF_MESSAGES,
    })
    const brief = latestBrief(page.messages)
    if (brief) return brief
    unopened ||= page.messages.some((message) => isBrief(message) && message.bodyText === undefined)
    before = page.nextBeforeSequence
    const oldest = Date.parse(page.messages[0]?.createdAt ?? '')
    if (before === undefined || !(Date.now() - oldest < BRIEF_REACH_MS)) break
  }
  if (unopened) throw new Error('Octy’s brief could not be opened')
  return undefined
}

/** The latest brief across the workspaces whose machine approved this browser. */
export function loadRemoteBriefing(): Promise<RemoteBriefingRead> {
  return whileSignedIn(async () => {
    const client = remoteClient()
    const workspaces = await openWorkspaces()
    const failures: unknown[] = []
    const read = await Promise.all(
      workspaces.map(async (workspace): Promise<RemoteBriefing | 'locked' | undefined> => {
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
          const brief = await readLatestBrief(workspace.id, channel.id)
          return brief
            ? {
                workspaceId: workspace.id,
                channelId: channel.id,
                text: briefingText(brief.bodyText!),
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
    const briefs = read.filter((entry) => typeof entry === 'object')
    const brief = briefs.toSorted(
      (left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt)
    )[0]
    if (brief) return { state: 'brief', brief }
    if (read.includes('locked')) return { state: 'locked' }
    // "None yet" is only true when every conversation was read.
    if (failures.length > 0) throw failures[0]
    return { state: 'none' }
  })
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
  return mergeMachineUsage([], machines).machines.map((machine): RemoteMachineUsage => ({
    machineId: machine.machineId,
    name: machine.name,
    status: machine.status,
    ...(machine.observedAt ? { observedAt: machine.observedAt } : {}),
    usage: limitUsage(machine.accounts, now).map((usage, index) => ({
      ...usage,
      id: `${machine.machineId}:${usage.id}:${index}`,
    })),
  }))
}

/** The account with the least left, which is the one to look at first. */
export function tightestUsage(machines: readonly RemoteMachineUsage[]): HomeUsage | undefined {
  return machines
    .flatMap((machine) => machine.usage)
    .filter((usage) => usage.percentLeft !== undefined)
    .toSorted((left, right) => left.percentLeft! - right.percentLeft!)[0]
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

/** Usage from every machine that approved this browser, as each machine reads its own sign-ins. */
export function loadRemoteUsage(): Promise<RemoteUsage> {
  return whileSignedIn(async () => {
    const workspaces = await openWorkspaces()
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
}
