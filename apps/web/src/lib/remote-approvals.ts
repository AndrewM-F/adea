import { ApiClientError } from '@adea-ai/api-client'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'
import {
  approvalMachineId,
  nameApprovalMachines,
  readMachineNames,
  type MachineNames,
} from '@adea-ai/workspace-ui/approval-machine-name'
import {
  pendingLeadApprovals,
  type PendingLeadApproval,
} from '@adea-ai/workspace-ui/lead-approval-decision'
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

const EMPTY_EVENTS: readonly RuntimeEvent[] = []
const EMPTY_RELEVANT: readonly RuntimeEvent[] = []
const EMPTY_PENDING: readonly PendingLeadApproval[] = []

type TurnEvents = Readonly<{
  workspace: Readonly<{ id: string; name: string }>
  channel: Readonly<{ id: string; title: string }>
  dispatchId: string
  events: readonly RuntimeEvent[]
  /** The workspace's machines by name, read when a machine change waits. */
  machineNames?: MachineNames
}>

const EMPTY_TURNS: readonly TurnEvents[] = []

type PendingEntry = {
  relevant?: readonly RuntimeEvent[]
  pending?: readonly PendingLeadApproval[]
}

type PendingCache = Map<readonly RuntimeEvent[], PendingEntry>

type ProjectionOptions = Readonly<{
  pending?: PendingCache
  rows?: ReadonlyMap<string, RemoteApproval>
  approvals?: readonly RemoteApproval[]
}>

const EMPTY_APPROVALS: readonly RemoteApproval[] = []
const EMPTY_APPROVAL_ROWS: ReadonlyMap<string, RemoteApproval> = new Map()
const EMPTY_STATUS_ROWS: ReadonlyMap<string, RemoteWorkspaceStatus> = new Map()
let lastApprovals: readonly RemoteApproval[] = EMPTY_APPROVALS
let lastApprovalRows: ReadonlyMap<string, RemoteApproval> = EMPTY_APPROVAL_ROWS
let lastStatusRows: ReadonlyMap<string, RemoteWorkspaceStatus> = EMPTY_STATUS_ROWS
let lastStatusList: readonly RemoteWorkspaceStatus[] = []
let lastRawStatusList: readonly RemoteWorkspaceStatus[] = []

function clearProjectionCache(): void {
  lastApprovals = EMPTY_APPROVALS
  lastApprovalRows = EMPTY_APPROVAL_ROWS
  lastStatusRows = EMPTY_STATUS_ROWS
  lastStatusList = []
  lastRawStatusList = []
}

/** Pending approvals for one turn's events, parsed once per read even when checked by several passes. */
const pendingFor = (
  events: readonly RuntimeEvent[],
  cache: PendingCache | undefined
): readonly PendingLeadApproval[] => {
  let record = cache?.get(events)
  if (record?.pending !== undefined) return record.pending
  let relevant = record?.relevant
  if (relevant === undefined) {
    // Only approval lifecycle events can settle or request an approval; skipping the turn's prose
    // leaves the shared parser with the same requests in the same order.
    if (events.length === 0) {
      relevant = EMPTY_RELEVANT
    } else {
      let collected: RuntimeEvent[] | undefined
      for (const event of events) {
        const { kind } = event
        if (
          kind === 'approval.requested' ||
          kind === 'approval.resolved' ||
          kind === 'approval.expired'
        ) {
          if (!collected) collected = []
          collected.push(event)
        }
      }
      relevant = collected ?? EMPTY_RELEVANT
    }
    if (cache) {
      if (record) record.relevant = relevant
      else {
        record = { relevant }
        cache.set(events, record)
      }
    }
  }
  const pending = relevant.length === 0 ? EMPTY_PENDING : pendingLeadApprovals(relevant)
  if (record) record.pending = pending
  return pending
}

const hasPendingApprovals = (
  turns: readonly TurnEvents[],
  cache: PendingCache | undefined
): boolean => {
  for (const turn of turns) if (pendingFor(turn.events, cache).length > 0) return true
  return false
}

/** Only the turns carrying a machine change need the workspace's machine names looked up. */
const namedApprovals = (
  pending: readonly PendingLeadApproval[],
  names: MachineNames | undefined
): readonly PendingLeadApproval[] => {
  if (names === undefined || names.size === 0) return pending
  if (!pending.some(approvalMachineId)) return pending
  return nameApprovalMachines(pending, names)
}

function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (typeof left !== 'object' || left === null || typeof right !== 'object' || right === null)
    return false
  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) return false
    for (let index = 0; index < left.length; index += 1)
      if (!sameValue(left[index], right[index])) return false
    return true
  }
  if (Array.isArray(right)) return false
  let keys = 0
  for (const key in left) {
    if (!Object.prototype.hasOwnProperty.call(left, key)) continue
    keys += 1
    if (!Object.prototype.hasOwnProperty.call(right, key)) return false
    if (!sameValue((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]))
      return false
  }
  let rightKeys = 0
  for (const key in right) if (Object.prototype.hasOwnProperty.call(right, key)) rightKeys += 1
  return keys === rightKeys
}

const APPROVAL_BASE_KEYS = 5

/** Whether a projected approval row still carries the same turn fields and request fields. */
function sameApprovalRow(
  previous: RemoteApproval,
  workspaceId: string,
  workspaceName: string,
  channelId: string,
  channelTitle: string,
  dispatchId: string,
  approval: PendingLeadApproval
): boolean {
  if (
    previous.workspaceId !== workspaceId ||
    previous.workspaceName !== workspaceName ||
    previous.channelId !== channelId ||
    previous.channelTitle !== channelTitle ||
    previous.dispatchId !== dispatchId
  )
    return false
  const previousRecord = previous as unknown as Record<string, unknown>
  const nextRecord = approval as unknown as Record<string, unknown>
  let nextKeys = 0
  for (const key in nextRecord) {
    if (!Object.prototype.hasOwnProperty.call(nextRecord, key)) continue
    nextKeys += 1
    if (!sameValue(previousRecord[key], nextRecord[key])) return false
  }
  let previousKeys = 0
  for (const key in previousRecord)
    if (Object.prototype.hasOwnProperty.call(previousRecord, key)) previousKeys += 1
  return previousKeys === APPROVAL_BASE_KEYS + nextKeys
}

function projectApprovals(
  turnLists: readonly (readonly TurnEvents[])[],
  options: ProjectionOptions
): Readonly<{ approvals: readonly RemoteApproval[]; rows?: ReadonlyMap<string, RemoteApproval> }> {
  const seen = new Set<string>()
  const cachedRows = options.rows
  const nextRows = cachedRows ? new Map<string, RemoteApproval>() : undefined
  const previousApprovals = options.approvals
  let built: RemoteApproval[] | undefined
  let position = 0
  for (const turns of turnLists) {
    for (const turn of turns) {
      const pending = pendingFor(turn.events, options.pending)
      if (pending.length === 0) continue
      const workspaceId = turn.workspace.id
      const workspaceName = turn.workspace.name
      const channelId = turn.channel.id
      const channelTitle = turn.channel.title
      const dispatchId = turn.dispatchId
      for (const approval of namedApprovals(pending, turn.machineNames)) {
        const key = `${workspaceId}:${dispatchId}:${approval.approvalId}`
        if (seen.has(key)) continue
        seen.add(key)
        const previousRow = cachedRows?.get(key)
        const row: RemoteApproval =
          previousRow !== undefined &&
          sameApprovalRow(
            previousRow,
            workspaceId,
            workspaceName,
            channelId,
            channelTitle,
            dispatchId,
            approval
          )
            ? previousRow
            : {
                workspaceId,
                workspaceName,
                channelId,
                channelTitle,
                dispatchId,
                ...approval,
              }
        nextRows?.set(key, row)
        if (!built) {
          if (!previousApprovals || previousApprovals[position] !== row) {
            built = previousApprovals ? previousApprovals.slice(0, position) : []
            built.push(row)
          }
        } else built.push(row)
        position += 1
      }
    }
  }
  let approvals: readonly RemoteApproval[]
  if (built) approvals = built
  else if (previousApprovals && previousApprovals.length === position) approvals = previousApprovals
  else if (previousApprovals) approvals = previousApprovals.slice(0, position)
  else approvals = []
  return { approvals, rows: nextRows }
}

/** Every pending approval across the turns read, oldest turn first as listed, without repeats. */
export function remoteApprovals(turns: readonly TurnEvents[]): RemoteApproval[] {
  const projected = projectApprovals([turns], {})
  // With no previous projection to reuse, the list is always freshly built and mutable.
  return projected.approvals as RemoteApproval[]
}

const compareWorkspaceStatuses = (
  left: RemoteWorkspaceStatus,
  right: RemoteWorkspaceStatus
): number =>
  Number(right.isPersonal) - Number(left.isPersonal) ||
  left.workspaceName.localeCompare(right.workspaceName)

/** Personal workspace first, then the rest by name. */
export function sortWorkspaceStatuses(
  workspaces: readonly RemoteWorkspaceStatus[]
): RemoteWorkspaceStatus[] {
  return workspaces.toSorted(compareWorkspaceStatuses)
}

type ReadTurnEvents = Readonly<{
  events: RuntimeEvent[]
  /** The approval lifecycle events seen while copying, kept so the shared parser need not rescan prose. */
  relevant?: RuntimeEvent[]
}>

/** Reads one turn's events from its machine until the page says it is complete or stops moving. */
async function readTurnEvents(
  source: Readonly<{
    events(
      afterSeq: number,
      waitMs: number
    ): Promise<Readonly<{ events: readonly RuntimeEvent[]; nextSeq: number; complete: boolean }>>
  }>,
  collectRelevant: boolean
): Promise<ReadTurnEvents> {
  const events: RuntimeEvent[] = []
  let relevant: RuntimeEvent[] | undefined
  let afterSeq = 0
  for (let page = 0; page < MAX_EVENT_PAGES; page += 1) {
    const next = await source.events(afterSeq, 0)
    for (const event of next.events) {
      events.push(event)
      if (!collectRelevant) continue
      const { kind } = event
      if (
        kind === 'approval.requested' ||
        kind === 'approval.resolved' ||
        kind === 'approval.expired'
      ) {
        if (!relevant) relevant = []
        relevant.push(event)
      }
    }
    if (next.complete || next.events.length === 0 || next.nextSeq <= afterSeq) break
    afterSeq = next.nextSeq
  }
  return relevant ? { events, relevant } : { events }
}

const refused = (error: unknown) =>
  error instanceof ApiClientError && (error.status === 403 || error.status === 404)
const unauthorized = (error: unknown) => error instanceof ApiClientError && error.status === 401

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
  client = remoteClient(),
  pendingCache?: PendingCache
): Promise<WorkspaceTurns> {
  let failure: unknown
  let unread = false
  const listedChannels = await client.listChannels(workspace.id)
  const channels: Array<(typeof listedChannels)[number]> = []
  for (const channel of listedChannels)
    if (channel.lifecycleState === 'active') channels.push(channel)
  const perChannel = await Promise.all(
    channels.map(async (channel) => {
      const read = { workspace, channel: { id: channel.id, title: channel.title } }
      const { leadTurns } = await client
        .getChannelLeadTurns(workspace.id, channel.id, { limit: TURNS_PER_CHANNEL })
        .catch((error: unknown) => {
          // A conversation deleted meanwhile has nothing waiting.
          if (!refused(error)) failure = error
          return { leadTurns: [] as readonly ApiLeadTurnStatus[] }
        })
      const live: Array<ApiLeadTurnStatus & { dispatchId: string }> = []
      for (const turn of leadTurns)
        if (LIVE_TURN_STATES.has(turn.state) && typeof turn.dispatchId === 'string')
          live.push(turn as ApiLeadTurnStatus & { dispatchId: string })
      return Promise.all(
        live.map(async (turn) => {
          recordLeadJobs(client, workspace.id, turn.intentId)
          // Only the machine knows that a request ran out: it moves the turn on without an event,
          // and Adea's record of the turn follows once someone reads it there. A status that can't
          // be read hides nothing; the machine checks every decision again.
          const observed = await client.getLeadTurnStatus(workspace.id, turn.intentId).then(
            ({ leadTurn }) => leadTurn?.state ?? turn.state,
            () => 'awaiting_input' as const
          )
          if (observed !== 'awaiting_input')
            return { ...read, dispatchId: turn.dispatchId, events: EMPTY_EVENTS }
          const source = client.leadTurnEvents(workspace.id, {
            dispatchId: turn.dispatchId,
            messageId: turn.messageId,
          })
          // A turn whose machine cannot be read right now marks the read rather than failing the page.
          // One that answered with something this page cannot read is toasted: it may wait on them.
          const readEvents = source
            ? await readTurnEvents(source, pendingCache !== undefined).catch((error: unknown) => {
                reportUnreadableLeadTurn(error, turn.dispatchId)
                unread = true
                return undefined
              })
            : undefined
          if (!readEvents) return { ...read, dispatchId: turn.dispatchId, events: EMPTY_EVENTS }
          const { events, relevant } = readEvents
          if (pendingCache) pendingCache.set(events, { relevant: relevant ?? EMPTY_RELEVANT })
          return { ...read, dispatchId: turn.dispatchId, events }
        })
      )
    })
  )
  const turns = perChannel.flat()
  let machineWaits = false
  for (const turn of turns)
    if (pendingFor(turn.events, pendingCache).some(approvalMachineId)) {
      machineWaits = true
      break
    }
  if (!machineWaits) return { turns, failure, unread }
  const machineNames = await readMachineNames(client, workspace.id)
  for (const turn of turns) Object.assign(turn, { machineNames })
  return { turns, failure, unread }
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
    const listed = await client.listWorkspaces()
    const workspaces: Array<(typeof listed)[number]> = []
    for (const workspace of listed) if (!workspace.deletionPending) workspaces.push(workspace)
    if (offlineNow()) throw new RemoteOfflineError('Offline')
    const pendingCache: PendingCache = new Map()
    const read = await Promise.all(
      workspaces.map(async (workspace) => {
        let unreached: unknown
        const access = await connectRemoteWorkspace(workspace).catch(
          (error: unknown): RemoteWorkspaceAccess => {
            if (!refused(error)) unreached = error
            return 'no_machine'
          }
        )
        const { turns, failure, ...found }: WorkspaceTurns =
          access === 'connected'
            ? await workspaceTurns(workspace, undefined, pendingCache).catch((error: unknown) => ({
                turns: EMPTY_TURNS,
                ...(refused(error) ? {} : { failure: error }),
              }))
            : { turns: EMPTY_TURNS }
        // The members are read only where something waits.
        const theirs =
          hasPendingApprovals(turns, pendingCache) && (await decidedByAnother(workspace))
        return {
          workspace,
          access,
          turns: theirs ? EMPTY_TURNS : turns,
          failure,
          unreached,
          unread: unreached !== undefined || found.unread === true,
        }
      })
    )
    // The lists above may have come from what is kept here; an approval must not.
    if (offlineNow()) throw new RemoteOfflineError('Offline')
    const projected = projectApprovals(
      read.map((entry) => entry.turns),
      { pending: pendingCache, rows: lastApprovalRows, approvals: lastApprovals }
    )
    const approvals = projected.approvals
    // What was found still shows; finding nothing says "nothing waits" only when all of it was read.
    // A failed connection holds back no workspace that connected or asks to approve this browser.
    let asks = false
    for (const entry of read)
      if (entry.access !== 'no_machine') {
        asks = true
        break
      }
    let firstFailure: unknown
    let firstUnauthorized: unknown
    for (const entry of read) {
      const failed = entry.failure ?? (asks ? undefined : entry.unreached)
      if (failed === undefined || failed === null) continue
      if (firstFailure === undefined) firstFailure = failed
      if (firstUnauthorized === undefined && unauthorized(failed)) firstUnauthorized = failed
    }
    const failure = firstUnauthorized ?? firstFailure
    if (failure && (approvals.length === 0 || unauthorized(failure))) throw failure
    const statuses: RemoteWorkspaceStatus[] = []
    const nextStatusRows = new Map<string, RemoteWorkspaceStatus>()
    const claimed = new Set<string>()
    for (const entry of read) {
      const { workspace, access } = entry
      const workspaceId = workspace.id
      const workspaceName = workspace.name
      const isPersonal = workspace.isPersonal === true
      const previous = claimed.has(workspaceId) ? undefined : lastStatusRows.get(workspaceId)
      claimed.add(workspaceId)
      const row: RemoteWorkspaceStatus =
        previous !== undefined &&
        previous.workspaceId === workspaceId &&
        previous.workspaceName === workspaceName &&
        previous.isPersonal === isPersonal &&
        previous.access === access
          ? previous
          : { workspaceId, workspaceName, isPersonal, access }
      if (!nextStatusRows.has(workspaceId)) nextStatusRows.set(workspaceId, row)
      statuses.push(row)
    }
    const sameList = (
      left: readonly RemoteWorkspaceStatus[],
      right: readonly RemoteWorkspaceStatus[]
    ) => {
      if (left.length !== right.length) return false
      for (let index = 0; index < left.length; index += 1)
        if (left[index] !== right[index]) return false
      return true
    }
    let workspacesList: readonly RemoteWorkspaceStatus[]
    if (sameList(statuses, lastRawStatusList)) {
      // Same rows in the same read order: the last sorted list still stands.
      workspacesList = lastStatusList
    } else {
      const sorted = statuses.toSorted(compareWorkspaceStatuses)
      workspacesList = sameList(sorted, lastStatusList) ? lastStatusList : sorted
    }
    lastApprovals = approvals
    if (projected.rows) lastApprovalRows = projected.rows
    lastStatusRows = nextStatusRows
    lastStatusList = workspacesList
    lastRawStatusList = statuses
    let unread = false
    for (const entry of read)
      if (entry.unread) {
        unread = true
        break
      }
    return {
      approvals,
      workspaces: workspacesList,
      unread,
    }
  } catch (error) {
    if (unauthorized(error)) {
      clearProjectionCache()
      throw new RemoteSignedOutError('Signed out')
    }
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
