import { ApiClientError } from '@adea-ai/api-client'
import type { AgentSummary, ChannelReadStateSummary, ChannelSummary } from '@adea-ai/types'
import { channelReadsUnread } from '@adea-ai/workspace-ui/conversation-read-state'
import { createPendingOpenings } from '@adea-ai/workspace-ui/pending-openings'
import { DEFAULT_DIRECT_TITLE, stopRepliesIn } from '@adea-ai/workspace-ui/workspace-model'

import { remoteClient } from './remote-client'
import { RemoteSignedOutError } from './remote-machines'
import { remoteNames } from './remote-names'

/** One conversation as the remote chat list shows it. */
export type RemoteConversation = Readonly<{
  workspaceId: string
  workspaceName: string
  channelId: string
  /** What the list calls it: a one-to-one conversation reads as its agent. */
  title: string
  /** The title it was given, which is what a rename starts from. */
  savedTitle: string
  kind: ChannelSummary['kind']
  updatedAt: string
  /** The conversation's version, which a rename or a delete has to name. */
  version: number
  /** Marked unread, or with messages this person has not seen. */
  unread: boolean
}>

type WorkspaceChannels = Readonly<{
  workspace: Readonly<{ id: string; name: string }>
  channels: readonly ChannelSummary[]
  agents?: readonly AgentSummary[]
  readState?: readonly ChannelReadStateSummary[]
}>

type WorkspaceProjection = Readonly<{
  workspaceId: string
  agentIds: readonly string[] | undefined
  agentNameList: readonly string[] | undefined
  agentNames: ReadonlyMap<string, string> | undefined
  readIds: readonly string[] | undefined
  readFlags: readonly boolean[] | undefined
  unread: ReadonlyMap<string, boolean> | undefined
  rows: readonly RemoteConversation[]
  times: readonly number[]
}>

type ConversationCache = Readonly<{
  workspaces: readonly WorkspaceProjection[]
  result: RemoteConversation[]
}>

const EMPTY_AGENTS: readonly AgentSummary[] = []
const EMPTY_READ_STATES: readonly ChannelReadStateSummary[] = []
const EMPTY_STRINGS: readonly string[] = []
const EMPTY_FLAGS: readonly boolean[] = []
const EMPTY_WORKSPACE_PROJECTIONS: readonly WorkspaceProjection[] = []

// Projections remember only the input primitives and parsed timestamps they were built from, so
// an unchanged refresh can reuse its rows without trusting object identity after in-place edits.
const conversationTimes = new WeakMap<RemoteConversation, number>()
let conversationCache: ConversationCache | undefined

function freshWorkspaceProjection(input: WorkspaceChannels): WorkspaceProjection {
  const { workspace, channels, agents, readState } = input
  const workspaceId = workspace.id
  const workspaceName = workspace.name
  const agentList = agents ?? EMPTY_AGENTS
  const states = readState ?? EMPTY_READ_STATES

  let agentIds: readonly string[] | undefined
  let agentNameList: readonly string[] | undefined
  let agentNames: ReadonlyMap<string, string> | undefined
  let agentReady = false
  let readIds: readonly string[] | undefined
  let readFlags: readonly boolean[] | undefined
  let unreadByChannel: ReadonlyMap<string, boolean> | undefined
  let readsReady = false
  const rows: RemoteConversation[] = []
  const times: number[] = []

  for (let channelIndex = 0; channelIndex < channels.length; channelIndex += 1) {
    const channel = channels[channelIndex]!
    if (channel.lifecycleState !== 'active') continue

    const channelId = channel.id
    const channelTitle = channel.title
    const kind = channel.kind
    const agentId = kind === 'direct_agent' ? channel.agentId : undefined
    const unopened = channel.unopened
    const updatedAt = channel.updatedAt
    const version = channel.version

    if (!readsReady) {
      readsReady = true
      const stateCount = states.length
      if (stateCount === 0) {
        readIds = EMPTY_STRINGS
        readFlags = EMPTY_FLAGS
        unreadByChannel = undefined
      } else {
        const ids: string[] = []
        const flags: boolean[] = []
        const byChannel = new Map<string, boolean>()
        for (let index = 0; index < stateCount; index += 1) {
          const state = states[index]!
          const id = state.channelId
          const unread = channelReadsUnread(state)
          ids[index] = id
          flags[index] = unread
          byChannel.set(id, unread)
        }
        readIds = ids
        readFlags = flags
        unreadByChannel = byChannel
      }
    }

    if (kind === 'direct_agent' && !agentReady) {
      agentReady = true
      const count = agentList.length
      if (count === 0) {
        agentIds = EMPTY_STRINGS
        agentNameList = EMPTY_STRINGS
        agentNames = undefined
      } else {
        const ids: string[] = []
        const names: string[] = []
        const byId = new Map<string, string>()
        for (let index = 0; index < count; index += 1) {
          const agent = agentList[index]!
          const id = agent.id
          const name = agent.name
          ids[index] = id
          names[index] = name
          byId.set(id, name)
        }
        agentIds = ids
        agentNameList = names
        agentNames = byId
      }
    }

    let title = channelTitle
    if (kind === 'direct_agent' && agentNames) {
      const key = agentId ?? ''
      if (agentNames.has(key)) {
        const name = agentNames.get(key) ?? 'Agent'
        title = channelTitle === DEFAULT_DIRECT_TITLE ? name : `${name} · ${channelTitle}`
      }
    }
    const savedTitle = unopened ? '' : channelTitle
    const unread = unreadByChannel?.get(channelId) ?? false
    const time = Date.parse(updatedAt)
    const row: RemoteConversation = {
      workspaceId,
      workspaceName,
      channelId,
      title,
      savedTitle,
      kind,
      updatedAt,
      version,
      unread,
    }
    conversationTimes.set(row, time)
    rows.push(row)
    times.push(time)
  }

  return {
    workspaceId,
    agentIds,
    agentNameList,
    agentNames,
    readIds,
    readFlags,
    unread: unreadByChannel,
    rows,
    times,
  }
}

function cachedWorkspaceProjection(
  cached: WorkspaceProjection,
  input: WorkspaceChannels
): Readonly<{ projection: WorkspaceProjection; rowsSame: boolean }> {
  const { workspace, channels, agents, readState } = input
  const workspaceId = workspace.id
  const workspaceName = workspace.name
  const agentList = agents ?? EMPTY_AGENTS
  const states = readState ?? EMPTY_READ_STATES

  let agentsSynced = false
  let agentIds: readonly string[] | undefined
  let agentNameList: readonly string[] | undefined
  let agentNames: ReadonlyMap<string, string> | undefined
  let readsSynced = false
  let readIds: readonly string[] | undefined
  let readFlags: readonly boolean[] | undefined
  let unreadByChannel: ReadonlyMap<string, boolean> | undefined

  const oldRows = cached.rows
  const oldTimes = cached.times
  let builtRows: RemoteConversation[] | undefined
  let builtTimes: number[] | undefined
  let lookup: Map<string, { positions: number[]; used: number }> | undefined
  let position = 0

  for (let channelIndex = 0; channelIndex < channels.length; channelIndex += 1) {
    const channel = channels[channelIndex]!
    if (channel.lifecycleState !== 'active') continue

    const channelId = channel.id
    const channelTitle = channel.title
    const kind = channel.kind
    const agentId = kind === 'direct_agent' ? channel.agentId : undefined
    const unopened = channel.unopened
    const updatedAt = channel.updatedAt
    const version = channel.version

    if (!readsSynced) {
      readsSynced = true
      const stateCount = states.length
      if (stateCount === 0) {
        if (cached.readIds && cached.readIds.length === 0) {
          readIds = cached.readIds
          readFlags = cached.readFlags
          unreadByChannel = cached.unread
        } else {
          readIds = EMPTY_STRINGS
          readFlags = EMPTY_FLAGS
          unreadByChannel = undefined
        }
      } else {
        const previousIds = cached.readIds
        const previousFlags = cached.readFlags
        let same =
          previousIds !== undefined &&
          previousFlags !== undefined &&
          previousIds.length === stateCount
        if (same) {
          for (let index = 0; index < stateCount; index += 1) {
            const state = states[index]!
            if (
              previousIds![index] !== state.channelId ||
              previousFlags![index] !== channelReadsUnread(state)
            ) {
              same = false
              break
            }
          }
        }
        if (same) {
          readIds = previousIds
          readFlags = previousFlags
          unreadByChannel = cached.unread
        } else {
          const ids: string[] = []
          const flags: boolean[] = []
          const byChannel = new Map<string, boolean>()
          for (let index = 0; index < stateCount; index += 1) {
            const state = states[index]!
            const id = state.channelId
            const unread = channelReadsUnread(state)
            ids[index] = id
            flags[index] = unread
            byChannel.set(id, unread)
          }
          readIds = ids
          readFlags = flags
          unreadByChannel = byChannel
        }
      }
    }

    if (kind === 'direct_agent' && !agentsSynced) {
      agentsSynced = true
      const count = agentList.length
      if (count === 0) {
        if (cached.agentIds && cached.agentIds.length === 0) {
          agentIds = cached.agentIds
          agentNameList = cached.agentNameList
          agentNames = cached.agentNames
        } else {
          agentIds = EMPTY_STRINGS
          agentNameList = EMPTY_STRINGS
          agentNames = undefined
        }
      } else {
        const previousIds = cached.agentIds
        const previousNames = cached.agentNameList
        let same =
          previousIds !== undefined && previousNames !== undefined && previousIds.length === count
        if (same) {
          for (let index = 0; index < count; index += 1) {
            const agent = agentList[index]!
            if (previousIds![index] !== agent.id || previousNames![index] !== agent.name) {
              same = false
              break
            }
          }
        }
        if (same) {
          agentIds = previousIds
          agentNameList = previousNames
          agentNames = cached.agentNames
        } else {
          const ids: string[] = []
          const names: string[] = []
          const byId = new Map<string, string>()
          for (let index = 0; index < count; index += 1) {
            const agent = agentList[index]!
            const id = agent.id
            const name = agent.name
            ids[index] = id
            names[index] = name
            byId.set(id, name)
          }
          agentIds = ids
          agentNameList = names
          agentNames = byId
        }
      }
    }

    let title = channelTitle
    if (kind === 'direct_agent' && agentNames) {
      const key = agentId ?? ''
      if (agentNames.has(key)) {
        const name = agentNames.get(key) ?? 'Agent'
        title = channelTitle === DEFAULT_DIRECT_TITLE ? name : `${name} · ${channelTitle}`
      }
    }
    const savedTitle = unopened ? '' : channelTitle
    const unread = unreadByChannel?.get(channelId) ?? false

    let old: RemoteConversation | undefined
    let oldTime = 0
    if (lookup) {
      const bucket = lookup.get(channelId)
      if (bucket && bucket.used < bucket.positions.length) {
        const oldIndex = bucket.positions[bucket.used++]!
        old = oldRows[oldIndex]
        oldTime = oldTimes[oldIndex]!
      }
    } else if (position < oldRows.length) {
      const candidate = oldRows[position]!
      if (candidate.channelId === channelId) {
        old = candidate
        oldTime = oldTimes[position]!
      } else {
        lookup = new Map()
        for (let index = 0; index < oldRows.length; index += 1) {
          const row = oldRows[index]!
          let bucket = lookup.get(row.channelId)
          if (!bucket) lookup.set(row.channelId, (bucket = { positions: [], used: 0 }))
          bucket.positions.push(index)
        }
        for (let index = 0; index < position; index += 1) {
          lookup.get(oldRows[index]!.channelId)!.used += 1
        }
        const bucket = lookup.get(channelId)
        if (bucket && bucket.used < bucket.positions.length) {
          const oldIndex = bucket.positions[bucket.used++]!
          old = oldRows[oldIndex]
          oldTime = oldTimes[oldIndex]!
        }
      }
    }

    let nextRow: RemoteConversation
    let nextTime: number
    if (
      old &&
      old.workspaceId === workspaceId &&
      old.workspaceName === workspaceName &&
      old.channelId === channelId &&
      old.title === title &&
      old.savedTitle === savedTitle &&
      old.kind === kind &&
      old.updatedAt === updatedAt &&
      old.version === version &&
      old.unread === unread
    ) {
      nextRow = old
      nextTime = oldTime
    } else {
      nextTime = old && old.updatedAt === updatedAt ? oldTime : Date.parse(updatedAt)
      nextRow = {
        workspaceId,
        workspaceName,
        channelId,
        title,
        savedTitle,
        kind,
        updatedAt,
        version,
        unread,
      }
      conversationTimes.set(nextRow, nextTime)
    }

    if (!builtRows) {
      if (oldRows[position] !== nextRow) {
        builtRows = oldRows.slice(0, position)
        builtTimes = oldTimes.slice(0, position)
        builtRows.push(nextRow)
        builtTimes.push(nextTime)
      }
    } else {
      builtRows.push(nextRow)
      builtTimes!.push(nextTime)
    }
    position += 1
  }

  let rows: readonly RemoteConversation[]
  let times: readonly number[]
  if (builtRows && builtTimes) {
    rows = builtRows
    times = builtTimes
  } else if (oldRows.length === position) {
    rows = oldRows
    times = oldTimes
  } else {
    rows = oldRows.slice(0, position)
    times = oldTimes.slice(0, position)
  }

  const nextAgentIds = agentsSynced ? agentIds : cached.agentIds
  const nextAgentNameList = agentsSynced ? agentNameList : cached.agentNameList
  const nextAgentNames = agentsSynced ? agentNames : cached.agentNames
  const nextReadIds = readsSynced ? readIds : cached.readIds
  const nextReadFlags = readsSynced ? readFlags : cached.readFlags
  const nextUnread = readsSynced ? unreadByChannel : cached.unread

  if (
    rows === cached.rows &&
    times === cached.times &&
    nextAgentIds === cached.agentIds &&
    nextAgentNameList === cached.agentNameList &&
    nextAgentNames === cached.agentNames &&
    nextReadIds === cached.readIds &&
    nextReadFlags === cached.readFlags &&
    nextUnread === cached.unread
  ) {
    return { projection: cached, rowsSame: true }
  }

  const projection: WorkspaceProjection = {
    workspaceId,
    agentIds: nextAgentIds,
    agentNameList: nextAgentNameList,
    agentNames: nextAgentNames,
    readIds: nextReadIds,
    readFlags: nextReadFlags,
    unread: nextUnread,
    rows,
    times,
  }
  return {
    projection,
    rowsSame: rows === cached.rows && times === cached.times,
  }
}

function projectWorkspace(
  cached: WorkspaceProjection | undefined,
  input: WorkspaceChannels
): Readonly<{ projection: WorkspaceProjection; rowsSame: boolean }> {
  if (!cached) return { projection: freshWorkspaceProjection(input), rowsSame: false }
  return cachedWorkspaceProjection(cached, input)
}

/** Every active conversation across the account's workspaces, most recently active first. */
export function remoteConversations(
  workspaces: readonly WorkspaceChannels[]
): RemoteConversation[] {
  const previous = conversationCache
  const oldWorkspaces = previous?.workspaces
  let nextWorkspaces: WorkspaceProjection[] | undefined
  let usedOld: Set<WorkspaceProjection> | undefined
  let allRowsSame =
    previous !== undefined &&
    oldWorkspaces !== undefined &&
    oldWorkspaces.length === workspaces.length

  for (let index = 0; index < workspaces.length; index += 1) {
    const input = workspaces[index]!
    const workspaceId = input.workspace.id
    let old: WorkspaceProjection | undefined
    if (!usedOld) {
      const atPosition = oldWorkspaces?.[index]
      if (atPosition && atPosition.workspaceId === workspaceId) old = atPosition
      else if (oldWorkspaces) {
        usedOld = new Set()
        for (let prior = 0; prior < index; prior += 1) {
          const priorOld = oldWorkspaces[prior]
          if (priorOld) usedOld.add(priorOld)
        }
        for (let candidateIndex = 0; candidateIndex < oldWorkspaces.length; candidateIndex += 1) {
          const candidate = oldWorkspaces[candidateIndex]!
          if (!usedOld.has(candidate) && candidate.workspaceId === workspaceId) {
            old = candidate
            usedOld.add(candidate)
            break
          }
        }
      }
    } else {
      for (let candidateIndex = 0; candidateIndex < oldWorkspaces!.length; candidateIndex += 1) {
        const candidate = oldWorkspaces![candidateIndex]!
        if (!usedOld.has(candidate) && candidate.workspaceId === workspaceId) {
          old = candidate
          usedOld.add(candidate)
          break
        }
      }
    }

    const { projection, rowsSame } = projectWorkspace(old, input)
    if (!nextWorkspaces) {
      if (oldWorkspaces?.[index] !== projection || oldWorkspaces.length <= index) {
        nextWorkspaces = oldWorkspaces ? oldWorkspaces.slice(0, index) : []
        nextWorkspaces.push(projection)
      }
    } else {
      nextWorkspaces.push(projection)
    }
    if (!previous || !old || oldWorkspaces?.[index] !== old || !rowsSame) allRowsSame = false
  }

  let nextList: readonly WorkspaceProjection[]
  if (nextWorkspaces) nextList = nextWorkspaces
  else if (oldWorkspaces) {
    nextList =
      oldWorkspaces.length === workspaces.length
        ? oldWorkspaces
        : oldWorkspaces.slice(0, workspaces.length)
  } else {
    nextList = EMPTY_WORKSPACE_PROJECTIONS
  }

  if (allRowsSame && previous) {
    if (nextList === oldWorkspaces) return previous.result
    conversationCache = { workspaces: nextList, result: previous.result }
    return previous.result
  }

  let total = 0
  for (let index = 0; index < nextList.length; index += 1) {
    total += nextList[index]!.rows.length
  }
  const result: RemoteConversation[] = []
  let at = 0
  for (let index = 0; index < nextList.length; index += 1) {
    const rows = nextList[index]!.rows
    for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
      result[at++] = rows[rowIndex]!
    }
  }
  result.sort((left, right) => {
    const byUpdated = conversationTimes.get(right)! - conversationTimes.get(left)!
    return byUpdated || left.title.localeCompare(right.title)
  })
  conversationCache = { workspaces: nextList, result }
  return result
}

/** Each workspace's latest successful refresh, separately for each part of its list. */
type LastRead<T> = Map<string, { revision: number; answer: T }>
const lastChannels: LastRead<readonly ChannelSummary[]> = new Map()
const lastAgents: LastRead<readonly AgentSummary[]> = new Map()
const lastReadState: LastRead<readonly ChannelReadStateSummary[]> = new Map()
let refreshRevision = 0

const orLast = <T>(last: LastRead<T>, workspaceId: string, revision: number, read: Promise<T>) =>
  read.then(
    (answer) => {
      if (revision > (last.get(workspaceId)?.revision ?? 0))
        last.set(workspaceId, { revision, answer })
      return answer
    },
    (error: unknown) => {
      if (error instanceof ApiClientError && error.status === 401) throw error
      return last.get(workspaceId)?.answer
    }
  )

/**
 * Loads every conversation across the account's workspaces. A workspace that fails keeps the ones
 * it had, with their names and unread marks, so a moment's trouble does not change the list.
 */
export async function loadRemoteConversations(): Promise<RemoteConversation[]> {
  const revision = ++refreshRevision
  const client = remoteClient()
  try {
    const workspaces = (await client.listWorkspaces()).filter(
      (workspace) => !workspace.deletionPending
    )
    const listed = await Promise.all(
      workspaces.map(async (workspace) => {
        const [channels, agents, readState] = await Promise.all([
          orLast(
            lastChannels,
            workspace.id,
            revision,
            remoteNames.opened(workspace, () => client.listChannels(workspace.id))
          ),
          orLast(lastAgents, workspace.id, revision, client.listAgents(workspace.id)),
          // Never read, the list still opens; nothing in that workspace shows as unread.
          orLast(
            lastReadState,
            workspace.id,
            revision,
            client.getReadState(workspace.id).then((answer) => answer.readState)
          ),
        ])
        return {
          workspace,
          channels: channels ?? [],
          agents,
          readState,
          answered: Boolean(channels),
        }
      })
    )
    // Nothing answered now or before: a failure to say so, not an account without conversations.
    let answered = false
    for (let index = 0; index < listed.length; index += 1) {
      if (listed[index]!.answered) {
        answered = true
        break
      }
    }
    if (listed.length > 0 && !answered) throw new Error('No workspace answered')
    return remoteConversations(listed)
  } catch (error) {
    if (error instanceof ApiClientError && error.status === 401)
      throw new RemoteSignedOutError('Signed out')
    throw error
  }
}

/** Someone to talk to, in one workspace. */
export type RemoteAgent = Readonly<{
  workspaceId: string
  workspaceName: string
  agent: AgentSummary
  /** The conversation this agent's row goes back to; without one a new conversation starts. */
  channelId?: string
}>

type ChannelSelectionSnapshot = Readonly<{
  agentId: string | undefined
  createdAt: string
  id: string
  title: string
}>

type ChannelSelectionEntry = {
  best: ChannelSelectionSnapshot
  bestDefault?: ChannelSelectionSnapshot
}

type ChannelSelection = Readonly<{
  snapshots: readonly ChannelSelectionSnapshot[]
  best: ReadonlyMap<string | undefined, ChannelSelectionEntry>
}>

type AgentOrder = Readonly<{
  flags: readonly number[]
  order: readonly number[]
}>

type AgentWorkspaceCache = Readonly<{
  selection: ChannelSelection
  ordering: AgentOrder
  result: RemoteAgent[]
}>

// Per workspace: the active direct-channel snapshots, the stable lead-first order and its rows.
const agentWorkspaceCaches = new Map<string, AgentWorkspaceCache>()

function selectedChannelOrder(
  left: ChannelSelectionSnapshot,
  right: ChannelSelectionSnapshot
): number {
  return left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id)
}

function buildChannelSelection(snapshots: readonly ChannelSelectionSnapshot[]): ChannelSelection {
  const best = new Map<string | undefined, ChannelSelectionEntry>()
  for (let index = 0; index < snapshots.length; index += 1) {
    const snapshot = snapshots[index]!
    let entry = best.get(snapshot.agentId)
    if (!entry) {
      entry = { best: snapshot }
      if (snapshot.title === DEFAULT_DIRECT_TITLE) entry.bestDefault = snapshot
      best.set(snapshot.agentId, entry)
      continue
    }
    if (selectedChannelOrder(snapshot, entry.best) < 0) entry.best = snapshot
    if (
      snapshot.title === DEFAULT_DIRECT_TITLE &&
      (!entry.bestDefault || selectedChannelOrder(snapshot, entry.bestDefault) < 0)
    )
      entry.bestDefault = snapshot
  }
  return { snapshots, best }
}

function syncChannelSelection(
  cached: ChannelSelection | undefined,
  channels: readonly ChannelSummary[]
): ChannelSelection {
  if (cached) {
    const previous = cached.snapshots
    let position = 0
    let same = true
    for (let index = 0; index < channels.length; index += 1) {
      const channel = channels[index]!
      if (channel.kind !== 'direct_agent') continue
      if (channel.lifecycleState !== 'active') continue
      const snapshot = previous[position]
      if (
        !snapshot ||
        snapshot.agentId !== channel.agentId ||
        snapshot.createdAt !== channel.createdAt ||
        snapshot.id !== channel.id ||
        snapshot.title !== channel.title
      ) {
        same = false
        break
      }
      position += 1
    }
    if (same && position === previous.length) return cached
  }
  const snapshots: ChannelSelectionSnapshot[] = []
  for (let index = 0; index < channels.length; index += 1) {
    const channel = channels[index]!
    if (channel.kind !== 'direct_agent') continue
    if (channel.lifecycleState !== 'active') continue
    snapshots[snapshots.length] = {
      agentId: channel.agentId,
      createdAt: channel.createdAt,
      id: channel.id,
      title: channel.title,
    }
  }
  return buildChannelSelection(snapshots)
}

function syncAgentOrder(
  cached: AgentOrder | undefined,
  agents: readonly AgentSummary[]
): AgentOrder {
  const count = agents.length
  if (cached && cached.flags.length === count) {
    let same = true
    for (let index = 0; index < count; index += 1) {
      const agent = agents[index]!
      let flag = 0
      if (agent.lifecycleState === 'active') {
        const external = agent.external
        if (external?.state !== 'revoked') flag = agent.isWorkspaceLead === true ? 2 : 1
      }
      if (cached.flags[index] !== flag) {
        same = false
        break
      }
    }
    if (same) return cached
  }
  const flags: number[] = []
  let eligible = 0
  let leads = 0
  for (let index = 0; index < count; index += 1) {
    const agent = agents[index]!
    let flag = 0
    if (agent.lifecycleState === 'active') {
      const external = agent.external
      if (external?.state !== 'revoked') flag = agent.isWorkspaceLead === true ? 2 : 1
    }
    flags[index] = flag
    if (flag !== 0) {
      eligible += 1
      if (flag === 2) leads += 1
    }
  }
  const order: number[] = []
  let leadIndex = 0
  let otherIndex = leads
  for (let index = 0; index < count; index += 1) {
    const flag = flags[index]!
    if (flag === 2) order[leadIndex++] = index
    else if (flag === 1) order[otherIndex++] = index
  }
  return { flags, order }
}

/** The agents a workspace offers, its lead first, each with the conversation to go back to. */
export function remoteAgents(
  workspace: Readonly<{ id: string; name: string }>,
  agents: readonly AgentSummary[],
  channels: readonly ChannelSummary[]
): RemoteAgent[] {
  const workspaceId = workspace.id
  const workspaceName = workspace.name
  const cached = agentWorkspaceCaches.get(workspaceId)
  const ordering = syncAgentOrder(cached?.ordering, agents)
  const selection = syncChannelSelection(cached?.selection, channels)
  const orderSame = cached !== undefined && ordering === cached.ordering
  const previousRows = orderSame ? cached.result : undefined
  const count = ordering.order.length
  let built: RemoteAgent[] | undefined

  for (let position = 0; position < count; position += 1) {
    const agent = agents[ordering.order[position]!]!
    const selectionEntry = selection.best.get(agent.id)
    let hasChannel = false
    let channelId: string | undefined
    if (selectionEntry) {
      const chosen = selectionEntry.bestDefault ?? selectionEntry.best
      channelId = chosen.id
      hasChannel = true
    }
    const previous = previousRows?.[position]
    let row: RemoteAgent
    if (
      previous &&
      previous.agent === agent &&
      previous.workspaceId === workspaceId &&
      previous.workspaceName === workspaceName &&
      (hasChannel
        ? 'channelId' in previous && previous.channelId === channelId
        : !('channelId' in previous))
    ) {
      row = previous
    } else {
      row = {
        workspaceId,
        workspaceName,
        agent,
        ...(hasChannel ? { channelId } : {}),
      }
    }
    if (!built) {
      if (!previousRows || previousRows[position] !== row) {
        built = previousRows ? previousRows.slice(0, position) : []
        built.push(row)
      }
    } else {
      built.push(row)
    }
  }

  let result: RemoteAgent[]
  if (built) result = built
  else if (previousRows) {
    result = previousRows.length === count ? previousRows : previousRows.slice(0, count)
  } else {
    result = []
  }

  if (
    cached &&
    ordering === cached.ordering &&
    selection === cached.selection &&
    result === cached.result
  )
    return cached.result

  agentWorkspaceCaches.set(workspaceId, { selection, ordering, result })
  return result
}

/** Everyone the account can talk to. A workspace that fails is skipped. */
export async function loadRemoteAgents(): Promise<RemoteAgent[]> {
  const client = remoteClient()
  try {
    const workspaces = (await client.listWorkspaces()).filter(
      (workspace) => !workspace.deletionPending
    )
    const read = await Promise.all(
      workspaces.map(async (workspace) => {
        try {
          const [agents, channels] = await Promise.all([
            client.listAgents(workspace.id),
            client.listChannels(workspace.id),
          ])
          return remoteAgents(workspace, agents, channels)
        } catch (error) {
          if (error instanceof ApiClientError && error.status === 401) throw error
          return undefined
        }
      })
    )
    // Nobody answered at all: a failure to say so, not an account without agents.
    let answered = false
    for (let index = 0; index < read.length; index += 1) {
      if (read[index]) {
        answered = true
        break
      }
    }
    if (read.length > 0 && !answered) throw new Error('No workspace answered')
    const result: RemoteAgent[] = []
    for (let index = 0; index < read.length; index += 1) {
      const workspaceAgents = read[index]
      if (!workspaceAgents) continue
      for (let row = 0; row < workspaceAgents.length; row += 1) {
        result[result.length] = workspaceAgents[row]!
      }
    }
    return result
  } catch (error) {
    if (error instanceof ApiClientError && error.status === 401)
      throw new RemoteSignedOutError('Signed out')
    throw error
  }
}

/**
 * Runs a change that names the conversation's version. The list can hold an older one (a reply
 * moved it on), so a refused change is tried once more at the version the server has now.
 */
async function atCurrentVersion(
  conversation: RemoteConversation,
  change: (version: number) => Promise<unknown>
): Promise<void> {
  try {
    await change(conversation.version)
  } catch (error) {
    if (!(error instanceof ApiClientError) || (error.status !== 409 && error.status !== 412))
      throw error
    const { channel } = await remoteClient().getChannel(
      conversation.workspaceId,
      conversation.channelId
    )
    if (channel.lifecycleState !== 'active') return
    await change(channel.version)
  }
}

export function renameRemoteConversation(
  conversation: RemoteConversation,
  title: string
): Promise<void> {
  return atCurrentVersion(conversation, (version) =>
    remoteNames.named({ id: conversation.workspaceId }, () =>
      remoteClient().updateChannel(
        conversation.workspaceId,
        conversation.channelId,
        { title },
        version
      )
    )
  )
}

/** Takes a conversation out of every list, on every device. */
export async function deleteRemoteConversation(conversation: RemoteConversation): Promise<void> {
  const { workspaceId, channelId, kind } = conversation
  await stopRepliesIn(remoteClient(), { workspaceId, id: channelId, kind })
  await atCurrentVersion(conversation, (version) =>
    remoteClient().archiveChannel(conversation.workspaceId, conversation.channelId, version)
  )
}

/** Marks a conversation unread, or read up to its newest message. */
export async function setRemoteConversationUnread(
  conversation: RemoteConversation,
  unread: boolean
): Promise<void> {
  const client = remoteClient()
  const { workspaceId, channelId } = conversation
  if (unread) {
    await client.setChannelReadState(workspaceId, channelId, { action: 'unread' })
    return
  }
  const { readState } = await client.getReadState(workspaceId, { channelIds: [channelId] })
  const lastReadSequence = readState.find(
    (state) => state.channelId === channelId
  )?.latestTopLevelSequence
  await client.setChannelReadState(workspaceId, channelId, {
    action: 'read',
    ...(lastReadSequence === undefined ? {} : { lastReadSequence }),
  })
}

/**
 * First messages on their way to the conversation just made for them. New conversation hands one
 * over and the conversation's own page sends it, so it lives outside both.
 */
export const remoteOpenings = createPendingOpenings()
