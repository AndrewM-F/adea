import type { ApiLeadTurnChild, ApiLeadTurnStatus } from '@adea-ai/api-client'
import type { RelayMachineChoice } from '@adea-ai/api-client/relay-machines'
import type {
  SceneRuntimeAvailability,
  SceneWorkspaceSnapshot,
} from '@adea-ai/app-core/scene-graph'
import type { AgentSummary, ChannelReadStateSummary, WorkspaceSummary } from '@adea-ai/types'

import { externalAgentIcon } from './agent-avatars'
import {
  agentViewConversations,
  conversationDisplayLabel,
  type WorkspaceNavigation,
} from './workspace-model'

/**
 * Virtual view's input, taken from what Agent view already reads (M26.02, #24): the workspace from
 * the bootstrap, the agents and the left sidebar's conversations from the same queries, the same
 * navigation selector and the same order and names the sidebar shows (`agentViewConversations`,
 * `conversationDisplayLabel`), the machine that runs Octy from the machine selection, and each focused
 * conversation's lead turns and child jobs from the same reads Tasks makes. Nothing here reads the
 * backend or keeps state of its own.
 */
export type VirtualSceneSources = Readonly<{
  workspace: Pick<WorkspaceSummary, 'id' | 'name' | 'scene'>
  agents: readonly AgentSummary[]
  /** `projectWorkspaceNavigation` over the conversation list: the sidebar, in its order. */
  navigation: WorkspaceNavigation
  /** The workspace's read state, which orders the sidebar by last activity. */
  readState: readonly Pick<ChannelReadStateSummary, 'channelId' | 'latestActivityAt'>[]
  /** `machineSelection(workspaceId)?.choice`; undefined until the shell resolved it. */
  machineChoice: RelayMachineChoice | null | undefined
  /** Lead turns per conversation id, newest first, as `getChannelLeadTurns` lists them. */
  leadTurns: ReadonlyMap<string, readonly ApiLeadTurnStatus[]>
  /** Child jobs per turn intent id, as `getLeadTurnChildren` lists them. */
  childJobs: ReadonlyMap<string, readonly ApiLeadTurnChild[]>
}>

export type VirtualSceneInput = Readonly<{
  snapshot: SceneWorkspaceSnapshot
  conversationOrder: readonly string[]
  turnOrder: readonly string[]
}>

/** Whether the machine that runs Octy is up; `unknown` until this browser's machine connection resolved it. */
export function sceneRuntime(
  choice: RelayMachineChoice | null | undefined
): SceneRuntimeAvailability {
  if (choice === undefined || choice === null) return 'unknown'
  if (!choice.machine) return 'offline'
  return choice.machine.state === 'online' ? 'online' : 'offline'
}

export function virtualSceneInput(sources: VirtualSceneSources): VirtualSceneInput {
  const listed = agentViewConversations(sources.navigation, sources.agents, sources.readState)
  const agentById = new Map(sources.agents.map((agent) => [agent.id, agent]))
  // An area is named as the sidebar names its row: a direct conversation reads as its Agent.
  const conversations = [...listed.direct, ...listed.group]
    .filter((channel) => channel.workspaceId === sources.workspace.id)
    .map((channel) => ({ ...channel, title: conversationDisplayLabel(channel, agentById) }))
  const shown = new Set(conversations.map(({ id }) => id))
  const turns: SceneWorkspaceSnapshot['turns'][number][] = []
  const turnOrder: string[] = []
  const childJobs: SceneWorkspaceSnapshot['childJobs'][number][] = []
  for (const [conversationId, leadTurns] of sources.leadTurns) {
    // A conversation the sidebar no longer lists (archived, or another workspace's) has no area.
    if (!shown.has(conversationId)) continue
    for (const turn of leadTurns) {
      turns.push({ conversationId, turn })
      turnOrder.push(turn.intentId)
      for (const child of sources.childJobs.get(turn.intentId) ?? [])
        childJobs.push({ intentId: turn.intentId, child })
    }
  }
  return {
    snapshot: {
      workspace: sources.workspace,
      runtime: sceneRuntime(sources.machineChoice),
      // The map draws a linked agent as its provider does; ADEA's own keep their initials.
      agents: sources.agents.map((agent) => {
        const icon = agent.avatarRef ? undefined : externalAgentIcon(agent)
        return icon ? { ...agent, avatarRef: icon } : agent
      }),
      conversations,
      threads: [],
      turns,
      childJobs,
      tasks: [],
    },
    conversationOrder: conversations.map(({ id }) => id),
    turnOrder,
  }
}

/** The conversations whose lead turns the map reads: the open one and the lead's own 1:1. */
export function focusedConversations(
  navigation: WorkspaceNavigation,
  agents: readonly Pick<AgentSummary, 'id' | 'isWorkspaceLead'>[],
  selectedChannelId: string | null
): readonly string[] {
  const lead = agents.find((agent) => agent.isWorkspaceLead)
  const leadChannel = lead
    ? navigation.directAgentChannels.find((channel) => channel.agentId === lead.id)
    : undefined
  const listed = new Set(
    [...navigation.directAgentChannels, ...navigation.groupChannels].map(({ id }) => id)
  )
  return [
    ...new Set(
      [selectedChannelId, leadChannel?.id].filter(
        (id): id is string => typeof id === 'string' && listed.has(id)
      )
    ),
  ]
}
