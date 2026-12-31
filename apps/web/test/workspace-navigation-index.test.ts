import { describe, expect, test } from 'bun:test'
import type { AgentSummary, ChannelSummary } from '@adea-ai/types'
import { automationsAgentFor } from '@adea-ai/workspace-ui/agent-automations-agent'
import { conversationDisplayLabel } from '@adea-ai/workspace-ui/workspace-model'
import { createWorkspaceNavigationIndex } from '../src/lib/workspace-navigation-index'

type Channel = Pick<ChannelSummary, 'id' | 'kind' | 'agentId' | 'workspaceId' | 'title'>
type Agent = Pick<
  AgentSummary,
  'id' | 'name' | 'workspaceId' | 'isWorkspaceLead' | 'lifecycleState'
>

const channel = (input: Partial<Channel> & { id: string }): Channel => ({
  kind: 'direct_agent',
  workspaceId: 'ws-a',
  title: 'New conversation',
  ...input,
})

const agent = (input: Partial<Agent> & { id: string }): Agent => ({
  name: `Agent ${input.id}`,
  workspaceId: 'ws-a',
  lifecycleState: 'active',
  ...input,
})

function referenceSuggestions(
  workspaceId: string | undefined,
  readOnly: boolean | undefined,
  channels: readonly Channel[],
  agents: readonly Agent[]
) {
  if (readOnly) return undefined
  const lead = agents.find((entry) => entry.isWorkspaceLead && entry.workspaceId === workspaceId)
  const direct =
    lead &&
    channels.find(
      (entry) =>
        entry.kind === 'direct_agent' &&
        entry.agentId === lead.id &&
        entry.workspaceId === workspaceId
    )
  return lead && direct
    ? { agent: { id: lead.id, name: lead.name }, channelId: direct.id }
    : undefined
}

function referenceConversationName(
  channelId: string,
  channels: readonly Channel[],
  agents: readonly Agent[]
) {
  const found = channels.find((entry) => entry.id === channelId)
  if (!found) return 'another conversation'
  const agentById = new Map(agents.map((entry) => [entry.id, entry]))
  return conversationDisplayLabel(found as unknown as ChannelSummary, agentById)
}

describe('workspace navigation lookups', () => {
  test('match the previous channel, agent and suggestion scans for every input', () => {
    const channels: Channel[] = [
      channel({ id: 'c-a1', agentId: 'a1', workspaceId: 'ws-a' }),
      channel({ id: 'c-a2', agentId: 'a2', workspaceId: 'ws-a', title: 'Custom chat' }),
      channel({ id: 'c-group', kind: 'group', workspaceId: 'ws-a', title: 'Group chat' }),
      channel({ id: 'c-a3', agentId: 'a3', workspaceId: 'ws-a' }),
      channel({ id: 'c-a1', agentId: 'a2', workspaceId: 'ws-a', title: 'Duplicate id' }),
      channel({ id: 'c-b1', agentId: 'a1', workspaceId: 'ws-b', title: 'Other workspace' }),
      channel({ id: 'c-orphan', agentId: 'missing', workspaceId: 'ws-a' }),
    ]
    const agents: Agent[] = [
      agent({ id: 'a1', name: 'Lead A', isWorkspaceLead: true }),
      agent({ id: 'a2', name: 'Helper A' }),
      agent({ id: 'a1', name: 'Lead B', workspaceId: 'ws-b' }),
      agent({ id: 'a2', name: 'Shadow A' }),
      agent({ id: 'a3', name: 'Second lead?', isWorkspaceLead: true }),
      agent({ id: 'a4', name: 'Archived', lifecycleState: 'archived' }),
    ]
    const index = createWorkspaceNavigationIndex(
      channels as unknown as ChannelSummary[],
      agents as unknown as AgentSummary[]
    )

    const workspaces = [undefined, 'ws-a', 'ws-b', 'missing']
    const channelIds = [null, ...channels.map((entry) => entry.id), 'missing']
    for (const workspaceId of workspaces) {
      for (const channelId of channelIds) {
        expect(index.agentForChannel(workspaceId, channelId)).toEqual(
          automationsAgentFor({
            workspaceId,
            channelId,
            channels: channels as unknown as ChannelSummary[],
            agents: agents as unknown as AgentSummary[],
          })
        )
      }
      for (const readOnly of [undefined, false, true]) {
        expect(index.taskSuggestions(workspaceId, readOnly)).toEqual(
          referenceSuggestions(workspaceId, readOnly, channels, agents)
        )
      }
    }
    for (const channelId of channelIds.filter((id): id is string => id !== null)) {
      expect(index.conversationName(channelId)).toBe(
        referenceConversationName(channelId, channels, agents)
      )
    }
  })

  test('indexes a large fixture once and answers selection changes with bounded reads', () => {
    const workspaceId = 'ws-1'
    const count = { reads: 0 }
    const read = (target: object) =>
      new Proxy(target, {
        get(value, property, receiver) {
          if (typeof property === 'string') count.reads++
          return Reflect.get(value, property, receiver)
        },
      })
    const list = <T extends object>(items: T[]) =>
      new Proxy(items, {
        get(value, property, receiver) {
          if (typeof property === 'string' || typeof property === 'symbol') count.reads++
          return Reflect.get(value, property, receiver)
        },
      }) as T[]

    const agents = list(
      Array.from({ length: 1000 }, (_, index) =>
        read(
          agent({
            id: `a-${index}`,
            name: `Agent ${index}`,
            workspaceId,
            isWorkspaceLead: index === 900,
          })
        )
      )
    )
    const channels = list(
      Array.from({ length: 1000 }, (_, index) =>
        read(
          index === 950
            ? channel({
                id: `c-${index}`,
                agentId: 'a-900',
                workspaceId,
                title: 'Octy',
              })
            : index < 900
              ? channel({ id: `c-${index}`, agentId: `a-${index}`, workspaceId })
              : channel({ id: `c-${index}`, kind: 'group', workspaceId, title: `Group ${index}` })
        )
      )
    )

    count.reads = 0
    const index = createWorkspaceNavigationIndex(
      channels as unknown as ChannelSummary[],
      agents as unknown as AgentSummary[]
    )
    const buildReads = count.reads
    expect(buildReads).toBeLessThanOrEqual(15_000)

    count.reads = 0
    for (let step = 0; step < 200; step++) {
      const channelId = `c-${100 + (step % 200)}`
      expect(index.agentForChannel(workspaceId, channelId)?.id).toBe(`a-${100 + (step % 200)}`)
      if (step % 10 === 0) {
        expect(index.taskSuggestions(workspaceId, false)?.channelId).toBe('c-950')
      }
      if (step % 5 === 0) {
        expect(index.conversationName(`c-${step}`)).toBe(`Agent ${step} · New conversation`)
      }
    }
    const lookupReads = count.reads
    // One index build answers 200 selection lookups, 20 suggestion lookups and 40 draft-name
    // lookups without rescanning the lists; a per-read scan would read well over this bound.
    expect(lookupReads).toBeLessThanOrEqual(5_000)
  })
})
