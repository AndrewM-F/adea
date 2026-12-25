import { ApiClientError } from '@adea-ai/api-client'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'
import {
  approvalMachineId,
  nameApprovalMachines,
  readMachineNames,
  type MachineNames,
} from '@adea-ai/workspace-ui/approval-machine-name'
import { pendingLeadApprovals } from '@adea-ai/workspace-ui/lead-approval-decision'
import { reportUnreadableLeadTurn } from '@adea-ai/workspace-ui/lead-turn-unreadable'

import { recordLeadJobs } from './home-lead-read'
import { offlineNow } from './offline/status'
import { remoteClient, remoteUserId } from './remote-client'
import { connectRemoteWorkspace, type RemoteWorkspaceAccess } from './remote-relay'
import { RemoteSignedOutError } from './remote-machines'

/**
 * The approvals the remote access pages show: every governed effect a running lead turn waits on,
 * across the account's workspaces. Reading them and deciding needs this browser approved on the
 * workspace's main machine, because both cross the relay sealed; a workspace that is not yet
 * approved is reported so the page can offer to ask.
 */
export type RemoteApproval = Readonly<{
  workspaceId: string
  workspaceName: string
  channelId: string
  channelTitle: string
  dispatchId: string
  approvalId: string
  prompt: string
  effectDigest: string
}>

export type RemoteWorkspaceStatus = Readonly<{
  workspaceId: string
  workspaceName: string
  isPersonal: boolean
  access: RemoteWorkspaceAccess
}>

export type RemoteApprovals = Readonly<{
  approvals: readonly RemoteApproval[]
  workspaces: readonly RemoteWorkspaceStatus[]
  /** A machine could not be read, so a request may wait that is not listed here. */
  unread: boolean
}>

type ApiLeadTurnStatus = Awaited<
  ReturnType<ReturnType<typeof remoteClient>['getChannelLeadTurns']>
>['leadTurns'][number]

/** Turn states whose approvals can still be decided. */
const LIVE_TURN_STATES: ReadonlySet<ApiLeadTurnStatus['state']> = new Set([
  'starting',
  'running',
  'awaiting_input',
])

/** How many recent turns per conversation one read looks at. */
const TURNS_PER_CHANNEL = 5
/** A turn waits on its newest events, so all of them are read; this only bounds a broken answer. */
const MAX_EVENT_PAGES = 200

type TurnEvents = Readonly<{
  workspace: Readonly<{ id: string; name: string }>
  channel: Readonly<{ id: string; title: string }>
  dispatchId: string
  events: readonly RuntimeEvent[]
  /** The workspace's machines by name, read when a machine change waits. */
  machineNames?: MachineNames
}>

/** Every pending approval across the turns read, oldest turn first as listed, without repeats. */
export function remoteApprovals(turns: readonly TurnEvents[]): RemoteApproval[] {
  const approvals: RemoteApproval[] = []
  const seen = new Set<string>()
  for (const turn of turns)
    for (const approval of nameApprovalMachines(
      pendingLeadApprovals(turn.events),
      turn.machineNames ?? new Map()
    )) {
      const key = `${turn.workspace.id}:${turn.dispatchId}:${approval.approvalId}`
      if (seen.has(key)) continue
      seen.add(key)
      approvals.push({
        workspaceId: turn.workspace.id,
        workspaceName: turn.workspace.name,
        channelId: turn.channel.id,
        channelTitle: turn.channel.title,
        dispatchId: turn.dispatchId,
        ...approval,
      })
    }
  return approvals
}

/** Personal workspace first, then the rest by name. */
export function sortWorkspaceStatuses(
  workspaces: readonly RemoteWorkspaceStatus[]
): RemoteWorkspaceStatus[] {
  return workspaces.toSorted(
    (left, right) =>
      Number(right.isPersonal) - Number(left.isPersonal) ||
      left.workspaceName.localeCompare(right.workspaceName)
  )
}

/** Reads one turn's events from its machine until the page says it is complete or stops moving. */
async function readTurnEvents(
  source: Readonly<{
    events(
      afterSeq: number,
      waitMs: number
    ): Promise<Readonly<{ events: readonly RuntimeEvent[]; nextSeq: number; complete: boolean }>>
  }>
): Promise<RuntimeEvent[]> {
  const events: RuntimeEvent[] = []
  let afterSeq = 0
  for (let page = 0; page < MAX_EVENT_PAGES; page += 1) {
    const next = await source.events(afterSeq, 0)
    events.push(...next.events)
    if (next.complete || next.events.length === 0 || next.nextSeq <= afterSeq) break
    afterSeq = next.nextSeq
  }
  return events
}

const refused = (error: unknown, ...statuses: readonly number[]) =>
  error instanceof ApiClientError && statuses.includes(error.status)

type WorkspaceTurns = Readonly<{
  turns: readonly TurnEvents[]
  /** Why a list of what runs could not be read: something may wait that is not in `turns`. */
  failure?: unknown
  /** A turn could not be read from its machine just now. */
  unread?: boolean
}>

/** A workspace's live turns with their events, read from its machine. */
export async function workspaceTurns(
  workspace: Readonly<{ id: string; name: string }>,
  client = remoteClient()
): Promise<WorkspaceTurns> {
  let failure: unknown
  let unread = false
  const channels = (await client.listChannels(workspace.id)).filter(
    (channel) => channel.lifecycleState === 'active'
  )
  const perChannel = await Promise.all(
    channels.map(async (channel) => {
      const { leadTurns } = await client
        .getChannelLeadTurns(workspace.id, channel.id, { limit: TURNS_PER_CHANNEL })
        .catch((error: unknown) => {
          // A conversation deleted meanwhile has nothing waiting.
          if (!refused(error, 403, 404)) failure = error
          return { leadTurns: [] as readonly ApiLeadTurnStatus[] }
        })
      const live = leadTurns.filter(
        (turn): turn is ApiLeadTurnStatus & { dispatchId: string } =>
          LIVE_TURN_STATES.has(turn.state) && typeof turn.dispatchId === 'string'
      )
      return Promise.all(
        live.map(async (turn) => {
          recordLeadJobs(client, workspace.id, turn.intentId)
          const read = { workspace, channel: { id: channel.id, title: channel.title } }
          // Only the machine knows that a request ran out: it moves the turn on without an event,
          // and Adea's record of the turn follows once someone reads it there. A status that can't
          // be read hides nothing; the machine checks every decision again.
          const observed = await client.getLeadTurnStatus(workspace.id, turn.intentId).then(
            ({ leadTurn }) => leadTurn?.state ?? turn.state,
            () => 'awaiting_input' as const
          )
          if (observed !== 'awaiting_input')
            return { ...read, dispatchId: turn.dispatchId, events: [] }
          const source = client.leadTurnEvents(workspace.id, {
            dispatchId: turn.dispatchId,
            messageId: turn.messageId,
          })
          // A turn whose machine cannot be read right now marks the read rather than failing the page.
          // One that answered with something this page cannot read is toasted: it may wait on them.
          const events = source
            ? await readTurnEvents(source).catch((error: unknown) => {
                reportUnreadableLeadTurn(error, turn.dispatchId)
                unread = true
                return []
              })
            : []
          return { ...read, dispatchId: turn.dispatchId, events }
        })
      )
    })
  )
  const turns = perChannel.flat()
  if (!turns.some((turn) => pendingLeadApprovals(turn.events).some(approvalMachineId)))
    return { turns, failure, unread }
  const machineNames = await readMachineNames(client, workspace.id)
  return { turns: turns.map((turn) => ({ ...turn, machineNames })), failure, unread }
}

/**
 * Whether someone else decides what waits in this workspace: only its owner does, as the
 * conversation says. Not known reads as no, since the machine checks every decision anyway.
 */
async function decidedByAnother(
  workspace: Readonly<{ id: string; isPersonal?: boolean }>
): Promise<boolean> {
  if (workspace.isPersonal) return false
  const [userId, read] = await Promise.all([
    remoteUserId(),
    remoteClient()
      .listWorkspaceMembers(workspace.id)
      .catch(() => undefined),
  ])
  return (
    userId !== undefined &&
    read !== undefined &&
    !read.members.some((member) => member.userId === userId && member.role === 'owner')
  )
}

/** Approvals are only ever shown as they are now, so without the server there are none to show. */
export class RemoteOfflineError extends Error {}

/** Loads every pending approval across the account's workspaces, and each workspace's access. */
export async function loadRemoteApprovals(): Promise<RemoteApprovals> {
  const client = remoteClient()
  try {
    const workspaces = (await client.listWorkspaces()).filter(
      (workspace) => !workspace.deletionPending
    )
    if (offlineNow()) throw new RemoteOfflineError('Offline')
    const read = await Promise.all(
      workspaces.map(async (workspace) => {
        let unreached: unknown
        const access = await connectRemoteWorkspace(workspace).catch(
          (error: unknown): RemoteWorkspaceAccess => {
            if (!refused(error, 403, 404)) unreached = error
            return 'no_machine'
          }
        )
        const { turns, failure, ...found }: WorkspaceTurns =
          access === 'connected'
            ? await workspaceTurns(workspace).catch((error: unknown) => ({
                turns: [],
                ...(refused(error, 403, 404) ? {} : { failure: error }),
              }))
            : { turns: [] }
        // The members are read only where something waits.
        const theirs =
          turns.some((turn) => pendingLeadApprovals(turn.events).length > 0) &&
          (await decidedByAnother(workspace))
        const status: RemoteWorkspaceStatus = {
          workspaceId: workspace.id,
          workspaceName: workspace.name,
          isPersonal: workspace.isPersonal === true,
          access,
        }
        return {
          status,
          turns: theirs ? [] : turns,
          failure,
          unreached,
          unread: unreached !== undefined || found.unread === true,
        }
      })
    )
    // The lists above may have come from what is kept here; an approval must not.
    if (offlineNow()) throw new RemoteOfflineError('Offline')
    const approvals = remoteApprovals(read.flatMap((entry) => entry.turns))
    // What was found still shows; finding nothing says "nothing waits" only when all of it was read.
    // A failed connection holds back no workspace that connected or asks to approve this browser.
    const asks = read.some((entry) => entry.status.access !== 'no_machine')
    const failures = read.flatMap(
      (entry) => entry.failure ?? (asks ? undefined : entry.unreached) ?? []
    )
    const failure = failures.find((error) => refused(error, 401)) ?? failures[0]
    if (failure && (approvals.length === 0 || refused(failure, 401))) throw failure
    return {
      approvals,
      workspaces: sortWorkspaceStatuses(read.map((entry) => entry.status)),
      unread: read.some((entry) => entry.unread),
    }
  } catch (error) {
    if (refused(error, 401)) throw new RemoteSignedOutError('Signed out')
    throw error
  }
}

/** Approves or denies one effect on the machine running its turn. Rejects with the machine's code. */
export function decideRemoteApproval(
  approval: RemoteApproval,
  decision: 'approve' | 'deny'
): Promise<unknown> {
  return remoteClient().answerLeadApproval(approval.workspaceId, {
    dispatchId: approval.dispatchId,
    approvalId: approval.approvalId,
    effectDigest: approval.effectDigest,
    decision,
  })
}
