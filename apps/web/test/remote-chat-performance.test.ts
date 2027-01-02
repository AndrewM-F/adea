// Correctness, equivalence, privacy and operation bounds for the remote chat list and agent
// projections. Warm refreshes must reuse unchanged rows without re-parsing, re-sorting or
// rescanning every channel for every agent.
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { flush } from 'solid-js'
import { ApiClientError } from '@adea-ai/api-client'
import type { AgentSummary, ChannelReadStateSummary, ChannelSummary } from '@adea-ai/types'
import { agentChatChannel } from '@adea-ai/workspace-ui/agent-view-surface'
import { channelReadsUnread } from '@adea-ai/workspace-ui/conversation-read-state'
import { newConversationAgents } from '@adea-ai/workspace-ui/new-conversation-model'
import { conversationDisplayLabel } from '@adea-ai/workspace-ui/workspace-model'

import type { RemoteAgent, RemoteConversation } from '../src/lib/remote-chat'

const refusal = (status: number) =>
  new ApiClientError('Refused', status, { error: { code: 'refused', message: 'Refused' } } as never)

type WorkspaceFixture = {
  workspace: { id: string; name: string; deletionPending?: boolean }
  channels: ChannelSummary[]
  agents: AgentSummary[]
  readState: ChannelReadStateSummary[]
}

let fixtures: WorkspaceFixture[] = []
let cloneReads = false
const failures = new Map<string, unknown>()
const calls = {
  workspaces: 0,
  channels: 0,
  agents: 0,
  readState: 0,
  updateChannel: 0,
  archiveChannel: 0,
  getChannel: 0,
  setReadState: 0,
}

const defaultListWorkspaces = async () => {
  calls.workspaces += 1
  return fixtures.map((entry) => ({
    id: entry.workspace.id,
    name: entry.workspace.name,
    deletionPending: entry.workspace.deletionPending === true,
  }))
}
const defaultListChannels = async (workspaceId: string) => {
  calls.channels += 1
  const failure = failures.get(`channels:${workspaceId}`)
  if (failure) throw failure
  const found = fixtures.find((entry) => entry.workspace.id === workspaceId)
  const channels = found?.channels ?? []
  return cloneReads ? structuredClone(channels) : channels
}
const defaultListAgents = async (workspaceId: string) => {
  calls.agents += 1
  const failure = failures.get(`agents:${workspaceId}`)
  if (failure) throw failure
  const found = fixtures.find((entry) => entry.workspace.id === workspaceId)
  const agents = found?.agents ?? []
  return cloneReads ? structuredClone(agents) : agents
}
const defaultGetReadState = async (workspaceId: string) => {
  calls.readState += 1
  const failure = failures.get(`readState:${workspaceId}`)
  if (failure) throw failure
  const found = fixtures.find((entry) => entry.workspace.id === workspaceId)
  const readState = found?.readState ?? []
  return { readState: cloneReads ? structuredClone(readState) : readState }
}

const client = {
  listWorkspaces: mock(defaultListWorkspaces),
  listChannels: mock(defaultListChannels),
  listAgents: mock(defaultListAgents),
  getReadState: mock(defaultGetReadState),
  updateChannel: mock(async () => {}),
  archiveChannel: mock(async () => {}),
  getChannel: mock(async () => ({
    channel: { id: 'chn_1', lifecycleState: 'active', version: 4 },
  })),
  setChannelReadState: mock(async () => {}),
}

void mock.module('../src/lib/remote-client', () => ({ remoteClient: () => client }))
void mock.module('../src/lib/remote-relay', () => ({
  connectRemoteWorkspace: async () => 'connected',
}))

afterAll(() => {
  mock.restore()
})

beforeEach(() => {
  fixtures = []
  cloneReads = false
  failures.clear()
  for (const key of Object.keys(calls) as (keyof typeof calls)[]) calls[key] = 0
  client.listWorkspaces.mockImplementation(defaultListWorkspaces)
  client.listChannels.mockImplementation(defaultListChannels)
  client.listAgents.mockImplementation(defaultListAgents)
  client.getReadState.mockImplementation(defaultGetReadState)
  client.updateChannel.mockClear()
  client.archiveChannel.mockClear()
  client.getChannel.mockClear()
  client.setChannelReadState.mockClear()
})

const channel = (id: string, extra: Partial<ChannelSummary> = {}): ChannelSummary => ({
  createdAt: '2026-01-01T00:00:00.000Z',
  id,
  isPrimaryProjectChannel: false,
  kind: 'direct_agent',
  lifecycleState: 'active',
  participants: [],
  sortOrder: 0,
  title: `Chat ${id}`,
  updatedAt: '2026-01-02T00:00:00.000Z',
  version: 1,
  visibility: 'participants',
  workspaceId: 'wsp_1',
  ...extra,
})

const agent = (id: string, extra: Partial<AgentSummary> = {}): AgentSummary => ({
  createdAt: '2026-01-01T00:00:00.000Z',
  id,
  lifecycleState: 'active',
  name: id,
  presentationMetadata: {},
  profile: { id: `profile_${id}`, state: 'available', version: '1' },
  updatedAt: '2026-01-01T00:00:00.000Z',
  workspaceId: 'wsp_1',
  ...extra,
})

const readState = (
  channelId: string,
  extra: Partial<ChannelReadStateSummary> = {}
): ChannelReadStateSummary => ({
  channelId,
  lastReadSequence: 0,
  latestTopLevelSequence: 0,
  manuallyUnread: false,
  threadUnreadCount: 0,
  threads: [],
  topLevelUnreadCount: 0,
  unread: false,
  workspaceId: 'wsp_1',
  ...extra,
})

/** The original projection, kept in the test as the equivalence oracle. */
function referenceConversations(
  workspaces: readonly {
    workspace: Readonly<{ id: string; name: string }>
    channels: readonly ChannelSummary[]
    agents?: readonly AgentSummary[]
    readState?: readonly ChannelReadStateSummary[]
  }[]
): RemoteConversation[] {
  const conversations: RemoteConversation[] = []
  for (const { workspace, channels, agents, readState: readsState } of workspaces) {
    const agentById = new Map((agents ?? []).map((entry) => [entry.id, entry]))
    const reads = new Map((readsState ?? []).map((state) => [state.channelId, state]))
    for (const entry of channels) {
      if (entry.lifecycleState !== 'active') continue
      conversations.push({
        workspaceId: workspace.id,
        workspaceName: workspace.name,
        channelId: entry.id,
        title: agentById.has(entry.agentId ?? '')
          ? conversationDisplayLabel(entry, agentById)
          : entry.title,
        savedTitle: entry.unopened ? '' : entry.title,
        kind: entry.kind,
        updatedAt: entry.updatedAt,
        version: entry.version,
        unread: channelReadsUnread(reads.get(entry.id)),
      })
    }
  }
  return conversations.toSorted(
    (left, right) =>
      Date.parse(right.updatedAt) - Date.parse(left.updatedAt) ||
      left.title.localeCompare(right.title)
  )
}

function referenceAgents(
  workspace: Readonly<{ id: string; name: string }>,
  agents: readonly AgentSummary[],
  channels: readonly ChannelSummary[]
): RemoteAgent[] {
  return newConversationAgents(agents)
    .filter((entry) => entry.external?.state !== 'revoked')
    .map((entry) => {
      const found = agentChatChannel(channels, entry.id)
      return {
        workspaceId: workspace.id,
        workspaceName: workspace.name,
        agent: entry,
        ...(found ? { channelId: found.id } : {}),
      }
    })
}

let moduleSeq = 0
function freshChat() {
  return import(`../src/lib/remote-chat.ts?performance=${++moduleSeq}`) as Promise<
    typeof import('../src/lib/remote-chat')
  >
}

type Counts = {
  dateParses: number
  mapAllocs: number
  jsonParses: number
  jsonStringifies: number
  arrayMethods: number
  arrayCallbacks: number
  sorts: number
  sortComparisons: number
}

async function measure<T>(run: () => T | Promise<T>): Promise<{ value: T; counts: Counts }> {
  const counts: Counts = {
    dateParses: 0,
    mapAllocs: 0,
    jsonParses: 0,
    jsonStringifies: 0,
    arrayMethods: 0,
    arrayCallbacks: 0,
    sorts: 0,
    sortComparisons: 0,
  }
  const originalParse = Date.parse
  Date.parse = ((value: string) => {
    counts.dateParses += 1
    return originalParse.call(Date, value)
  }) as typeof Date.parse
  const originalJsonParse = JSON.parse
  const originalJsonStringify = JSON.stringify
  ;(JSON as { parse: typeof JSON.parse }).parse = ((...args: Parameters<typeof JSON.parse>) => {
    counts.jsonParses += 1
    return originalJsonParse.apply(JSON, args)
  }) as typeof JSON.parse
  ;(JSON as { stringify: typeof JSON.stringify }).stringify = ((
    ...args: Parameters<typeof JSON.stringify>
  ) => {
    counts.jsonStringifies += 1
    return originalJsonStringify.apply(JSON, args)
  }) as typeof JSON.stringify
  const names = [
    'map',
    'filter',
    'toSorted',
    'flatMap',
    'forEach',
    'reduce',
    'some',
    'every',
    'find',
    'findIndex',
    'sort',
  ] as const
  const originals: Record<string, (...args: any[]) => any> = {}
  for (const name of names) {
    const original = (Array.prototype as any)[name] as (...args: any[]) => any
    originals[name] = original
    ;(Array.prototype as any)[name] = function (this: unknown, callback: any, ...rest: any[]) {
      counts.arrayMethods += 1
      if (name === 'sort') counts.sorts += 1
      if (typeof callback !== 'function') return original.call(this, callback, ...rest)
      if (name === 'sort') {
        return original.call(
          this,
          (left: unknown, right: unknown) => {
            counts.sortComparisons += 1
            return callback(left, right)
          },
          ...rest
        )
      }
      return original.call(
        this,
        function (this: unknown, ...args: any[]) {
          counts.arrayCallbacks += 1
          return callback.apply(this, args)
        },
        ...rest
      )
    }
  }
  const RealMap = globalThis.Map
  ;(globalThis as { Map: typeof Map }).Map = new Proxy(RealMap, {
    construct(target, args) {
      counts.mapAllocs += 1
      return Reflect.construct(target, args)
    },
  }) as typeof Map
  try {
    return { value: await run(), counts }
  } finally {
    Date.parse = originalParse
    ;(JSON as { parse: typeof JSON.parse }).parse = originalJsonParse
    ;(JSON as { stringify: typeof JSON.stringify }).stringify = originalJsonStringify
    for (const name of names) (Array.prototype as any)[name] = originals[name]
    ;(globalThis as { Map: typeof Map }).Map = RealMap
  }
}

type ReadCounts = {
  channel: number
  agent: number
  readState: number
  workspace: number
}

function counted<T extends object>(value: T, tick: () => void): T {
  return new Proxy(value, {
    get(target, property, receiver) {
      if (typeof property === 'string') tick()
      return Reflect.get(target, property, receiver)
    },
  })
}

function countedFixture(
  input: readonly WorkspaceFixture[],
  counts: ReadCounts
): WorkspaceFixture[] {
  return input.map((entry) => ({
    workspace: counted(entry.workspace, () => (counts.workspace += 1)),
    channels: entry.channels.map((item) =>
      counted(item, () => (counts.channel += 1))
    ) as ChannelSummary[],
    agents: entry.agents.map((item) => counted(item, () => (counts.agent += 1))) as AgentSummary[],
    readState: entry.readState.map((item) =>
      counted(item, () => (counts.readState += 1))
    ) as ChannelReadStateSummary[],
  }))
}

const emptyReadCounts = (): ReadCounts => ({ channel: 0, agent: 0, readState: 0, workspace: 0 })
const resetReadCounts = (counts: ReadCounts) => {
  counts.channel = 0
  counts.agent = 0
  counts.readState = 0
  counts.workspace = 0
}

function largeFixture(workspaceCount = 3, channelCount = 160, agentCount = 24): WorkspaceFixture[] {
  const output: WorkspaceFixture[] = []
  for (let w = 0; w < workspaceCount; w += 1) {
    const workspaceId = `wsp_${w}`
    const agents = Array.from({ length: agentCount }, (_, index) =>
      agent(`agent_${w}_${index}`, {
        name: `Agent ${index}`,
        isWorkspaceLead: index === 0,
        lifecycleState: index === agentCount - 1 ? 'archived' : 'active',
        workspaceId,
        ...(index === agentCount - 2
          ? {
              external: {
                provider: 'openai_dot',
                state: 'revoked',
                webhookSet: true,
                sharedContext: false,
              } as AgentSummary['external'],
            }
          : {}),
      })
    )
    const channels = Array.from({ length: channelCount }, (_, index) => {
      const direct = index % 10 < 6
      const group = !direct && index % 10 < 8
      const minutes = (w * 7919 + index * 104729) % 90_000
      return channel(`chn_${w}_${index}`, {
        workspaceId,
        kind: direct ? 'direct_agent' : group ? 'group' : 'project',
        lifecycleState: index % 11 === 0 ? 'archived' : 'active',
        agentId: direct ? agents[index % (agentCount - 1)]!.id : undefined,
        title: direct && index % 5 === 0 ? 'Direct conversation' : `Topic ${index}`,
        ...(index % 37 === 0 ? { unopened: true } : {}),
        createdAt: new Date(Date.UTC(2025, 0, 1) + index * 1000).toISOString(),
        updatedAt: new Date(Date.UTC(2026, 0, 1) - minutes * 60_000).toISOString(),
        version: (index % 7) + 1,
      })
    })
    const reads = channels.map((item, index) =>
      readState(item.id, {
        workspaceId,
        unread: index % 7 === 0,
        manuallyUnread: index % 19 === 0,
        unreadCount: index % 7 === 0 ? 2 : 0,
      })
    )
    output.push({
      workspace: { id: workspaceId, name: `Workspace ${w}` },
      channels,
      agents,
      readState: reads,
    })
  }
  return output
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested)
    Object.freeze(value)
  }
  return value
}

describe('remote chat equivalence and cache invalidation', () => {
  test('matches the reference order, labels, unread marks and saved titles across edge cases', async () => {
    const mod = await freshChat()
    const entriesFixtures: WorkspaceFixture[] = [
      {
        workspace: { id: 'wsp_1', name: 'Home' },
        agents: [
          agent('octy', { name: 'Octy' }),
          agent('octy', { name: 'Octy Two' }),
          agent('gone', { name: 'Gone', lifecycleState: 'archived' }),
        ],
        channels: [
          channel('direct_default', {
            agentId: 'octy',
            title: 'Direct conversation',
            updatedAt: '2026-02-01T00:00:00.000Z',
          }),
          channel('direct_named', {
            agentId: 'octy',
            title: 'Release',
            updatedAt: '2026-02-01T00:00:00.000Z',
          }),
          channel('unknown_agent', {
            agentId: 'missing',
            title: 'Old notes',
            updatedAt: '2026-02-01T00:00:00.000Z',
          }),
          channel('group', {
            kind: 'group',
            title: 'Team',
            updatedAt: '2026-01-31T00:00:00.000Z',
          }),
          channel('unopened', {
            agentId: 'octy',
            title: 'Secret title',
            unopened: true,
            updatedAt: 'not-a-date',
          }),
          channel('archived', {
            lifecycleState: 'archived',
            title: 'Archived',
            updatedAt: '2026-03-01T00:00:00.000Z',
          }),
        ],
        readState: [
          readState('direct_default', { manuallyUnread: true }),
          readState('direct_default', { unread: false }),
          readState('direct_named', { unread: true }),
        ],
      },
      {
        workspace: { id: 'wsp_2', name: 'Adea' },
        agents: [],
        channels: [
          channel('tie_a', { title: 'Alpha', updatedAt: 'invalid', workspaceId: 'wsp_2' }),
          channel('tie_b', { title: 'Beta', updatedAt: 'invalid', workspaceId: 'wsp_2' }),
          channel('tie_c', { title: 'Alpha', updatedAt: 'invalid', workspaceId: 'wsp_2' }),
        ],
        readState: [],
      },
    ]
    const input = entriesFixtures.map((entry) => ({
      workspace: entry.workspace,
      channels: entry.channels,
      agents: entry.agents,
      readState: entry.readState,
    }))
    const expected = referenceConversations(input)
    const first = mod.remoteConversations(input)
    expect(first).toEqual(expected)
    expect(first.find((entry) => entry.channelId === 'unopened')?.savedTitle).toBe('')
    expect(first.find((entry) => entry.channelId === 'direct_default')?.title).toBe('Octy Two')
    expect(first.find((entry) => entry.channelId === 'direct_default')?.unread).toBe(false)
    expect(first.find((entry) => entry.channelId === 'archived')).toBeUndefined()

    // Same input reuses the result; opening the sealed name reveals the saved title.
    expect(mod.remoteConversations(input)).toBe(first)
    const unopened = entriesFixtures[0]!.channels.find((entry) => entry.id === 'unopened')!
    delete (unopened as { unopened?: true }).unopened
    const opened = mod.remoteConversations(input)
    expect(opened).not.toBe(first)
    expect(opened.find((entry) => entry.channelId === 'unopened')?.savedTitle).toBe('Secret title')
    expect(opened.find((entry) => entry.channelId === 'direct_default')).toBe(
      first.find((entry) => entry.channelId === 'direct_default')
    )
    expect(mod.remoteConversations(input)).toEqual(referenceConversations(input))
  })

  test('reuses unchanged rows across clone refreshes and invalidates only changed rows', async () => {
    const mod = await freshChat()
    const data = largeFixture(3, 80, 12)
    const input = data.map((entry) => ({
      workspace: entry.workspace,
      channels: entry.channels,
      agents: entry.agents,
      readState: entry.readState,
    }))
    const first = mod.remoteConversations(input)
    expect(first).toEqual(referenceConversations(input))
    const cloned = structuredClone(input)
    const second = mod.remoteConversations(cloned)
    expect(second).toBe(first)
    for (let index = 0; index < first.length; index += 1) expect(second[index]).toBe(first[index])

    const changedChannel = data[1]!.channels.find((entry) => entry.lifecycleState === 'active')!
    changedChannel.updatedAt = '2027-12-31T00:00:00.000Z'
    data[1]!.readState.find((entry) => entry.channelId === changedChannel.id)!.unread = true
    const previousRow = first.find(
      (entry) => entry.workspaceId === 'wsp_1' && entry.channelId === changedChannel.id
    )!
    const updated = mod.remoteConversations(input)
    expect(updated).not.toBe(first)
    expect(updated[0]?.channelId).toBe(changedChannel.id)
    expect(updated[0]?.unread).toBe(true)
    expect(updated[0]).not.toBe(previousRow)
    expect(updated.find((entry) => entry.channelId === previousRow.channelId)).toBe(updated[0])
    const untouched = first.find(
      (entry) => entry.workspaceId !== 'wsp_1' && entry.channelId !== changedChannel.id
    )!
    expect(updated.find((entry) => entry.channelId === untouched.channelId)).toBe(untouched)

    // Agent renames recalculate titles for that workspace without re-creating other rows.
    const agentTarget = data[0]!.agents[1]!
    const channelForAgent = data[0]!.channels.find(
      (entry) =>
        entry.lifecycleState === 'active' &&
        entry.kind === 'direct_agent' &&
        entry.agentId === agentTarget.id
    )!
    const beforeAgentChange = mod.remoteConversations(input)
    agentTarget.name = 'Renamed lead'
    const afterAgentChange = mod.remoteConversations(input)
    expect(afterAgentChange).toEqual(referenceConversations(input))
    expect(afterAgentChange.find((entry) => entry.channelId === channelForAgent.id)).not.toBe(
      beforeAgentChange.find((entry) => entry.channelId === channelForAgent.id)
    )
    const unaffected = beforeAgentChange.find((entry) => entry.workspaceId === 'wsp_2')!
    expect(afterAgentChange.find((entry) => entry.channelId === unaffected.channelId)).toBe(
      unaffected
    )

    // Reordering channels changes stable tie order and matches the reference.
    input[0]!.channels = input[0]!.channels.toReversed()
    const reordered = mod.remoteConversations(input)
    expect(reordered).toEqual(referenceConversations(input))

    // Renaming a workspace updates its rows, removes a workspace's rows on removal.
    data[1]!.workspace.name = 'Adea renamed'
    expect(mod.remoteConversations(input)).toEqual(referenceConversations(input))
    const withoutFirst = input.slice(1)
    const narrowed = mod.remoteConversations(withoutFirst)
    expect(narrowed).toEqual(referenceConversations(withoutFirst))
    expect(narrowed.every((entry) => entry.workspaceId !== 'wsp_0')).toBe(true)
  })

  test('agent selection matches the shared rules and invalidates on channel and agent changes', async () => {
    const mod = await freshChat()
    const workspace = { id: 'wsp_agents', name: 'Agents' }
    const agents = [
      agent('lead', { name: 'Lead', isWorkspaceLead: true }),
      agent('other', { name: 'Other' }),
      agent('revoked', {
        name: 'Revoked',
        external: {
          provider: 'openai_dot',
          state: 'revoked',
          webhookSet: true,
          sharedContext: false,
        },
      }),
      agent('archived', { name: 'Archived', lifecycleState: 'archived' }),
      agent('other', { name: 'Other duplicate' }),
    ]
    const channels = [
      channel('a_default', {
        agentId: 'lead',
        title: 'Direct conversation',
        createdAt: '2026-01-02T00:00:00.000Z',
      }),
      channel('a_named', {
        agentId: 'lead',
        title: 'Release',
        createdAt: '2026-01-01T00:00:00.000Z',
      }),
      channel('a_other', {
        agentId: 'lead',
        title: 'Earlier',
        createdAt: '2025-12-01T00:00:00.000Z',
      }),
      channel('a_archived', {
        agentId: 'lead',
        title: 'Archived',
        lifecycleState: 'archived',
        createdAt: '2024-01-01T00:00:00.000Z',
      }),
      channel('b_default', {
        agentId: 'other',
        title: 'Direct conversation',
        createdAt: '2026-02-01T00:00:00.000Z',
      }),
      channel('b_tie', {
        agentId: 'other',
        title: 'Direct conversation',
        createdAt: '2026-02-01T00:00:00.000Z',
        id: 'b_tie',
      }),
      channel('c', { agentId: 'not-an-agent' }),
    ]
    const expected = referenceAgents(workspace, agents, channels)
    const first = mod.remoteAgents(workspace, agents, channels)
    expect(first).toEqual(expected)
    expect(first.map((entry) => [entry.agent.id, entry.channelId])).toEqual([
      ['lead', 'a_default'],
      ['other', 'b_default'],
      ['other', 'b_default'],
    ])
    expect(mod.remoteAgents(workspace, agents, channels)).toBe(first)
    expect(mod.remoteAgents(workspace, structuredClone(agents), structuredClone(channels))).toEqual(
      expected
    )

    // Changing a title makes another active direct conversation the preferred one.
    channels[0] = { ...channels[0]!, title: 'Renamed topic' }
    const next = mod.remoteAgents(workspace, agents, channels)
    expect(next).toEqual(referenceAgents(workspace, agents, channels))
    expect(next[0]?.channelId).toBe('a_other')
    expect(next[0]).not.toBe(first[0])

    // A lead change reorders without scanning channels per agent.
    agents.push(agent('newlead', { name: 'New Lead', isWorkspaceLead: true }))
    const reordered = mod.remoteAgents(workspace, agents, channels)
    expect(reordered).toEqual(referenceAgents(workspace, agents, channels))
    expect(reordered[0]?.agent.id).toBe('lead')
    expect(reordered[1]?.agent.id).toBe('newlead')
    // Revoking an agent removes its row; reactivating an archived one brings it back.
    agents[0] = {
      ...agents[0]!,
      external: {
        provider: 'openai_dot',
        state: 'revoked',
        webhookSet: true,
        sharedContext: false,
      },
    }
    const revoked = mod.remoteAgents(workspace, agents, channels)
    expect(revoked).toEqual(referenceAgents(workspace, agents, channels))
    expect(revoked.some((entry) => entry.agent.id === 'lead')).toBe(false)
    const archivedIndex = agents.findIndex((entry) => entry.id === 'archived')
    agents[archivedIndex] = { ...agents[archivedIndex]!, lifecycleState: 'active' }
    expect(mod.remoteAgents(workspace, agents, channels)).toEqual(
      referenceAgents(workspace, agents, channels)
    )
  })

  test('does not mutate inputs and handles prototype-looking identifiers safely', async () => {
    const mod = await freshChat()
    const workspace = { id: 'wsp_safe', name: 'Safe' }
    const agents = [
      agent('constructor', { name: 'Constructor', workspaceId: workspace.id }),
      agent('__proto__', { name: '__proto__', workspaceId: workspace.id }),
    ]
    const channels = [
      channel('__proto__', {
        workspaceId: workspace.id,
        agentId: 'constructor',
        title: 'Direct conversation',
        updatedAt: '2026-04-01T00:00:00.000Z',
      }),
      channel('constructor', {
        workspaceId: workspace.id,
        agentId: '__proto__',
        title: 'Named',
        updatedAt: '2026-03-01T00:00:00.000Z',
      }),
    ]
    const readStateItems = [
      readState('__proto__', { workspaceId: workspace.id, manuallyUnread: true }),
      readState('constructor', { workspaceId: workspace.id, unread: true }),
    ]
    const entries = deepFreeze([
      {
        workspace,
        agents,
        channels,
        readState: readStateItems,
      },
    ])
    expect(mod.remoteConversations(entries)).toEqual(referenceConversations(entries))
    expect(mod.remoteAgents(workspace, agents, channels)).toEqual(
      referenceAgents(workspace, agents, channels)
    )
    expect(entries[0]!.channels.map((entry) => entry.id)).toEqual(['__proto__', 'constructor'])
  })

  test('actions keep version retry, archived stop and pending opening cleanup', async () => {
    const mod = await freshChat()
    const [conversation] = mod.remoteConversations([
      {
        workspace: { id: 'wsp_action', name: 'Actions' },
        channels: [channel('a', { version: 1, workspaceId: 'wsp_action' })],
      },
    ])
    client.updateChannel.mockImplementation(
      async (_workspace: string, _channel: string, _input: unknown, version: number) => {
        if (version === 1) throw refusal(409)
      }
    )
    client.getChannel.mockImplementation(async () => ({
      channel: channel('a', { version: 4, workspaceId: 'wsp_action' }),
    }))
    await mod.renameRemoteConversation(conversation!, 'New name')
    expect(client.updateChannel.mock.calls.map((call) => call[3])).toEqual([1, 4])

    client.updateChannel.mockClear()
    client.updateChannel.mockImplementation(async () => {
      throw refusal(409)
    })
    client.getChannel.mockImplementation(async () => ({
      channel: channel('a', { lifecycleState: 'archived', version: 5, workspaceId: 'wsp_action' }),
    }))
    await mod.renameRemoteConversation(conversation!, 'Archived')
    expect(client.updateChannel.mock.calls.length).toBe(1)

    const opening = {
      channelId: 'a',
      submission: { bodyText: 'Hi', attachments: [], mentions: [], idempotencyKey: 'key' },
    } as unknown as Parameters<typeof mod.remoteOpenings.start>[0]
    mod.remoteOpenings.start(opening)
    flush()
    expect(mod.remoteOpenings.pending('a')).toBe(true)
    mod.remoteOpenings.taken('a')
    flush()
    expect(mod.remoteOpenings.pending('a')).toBe(true)
    mod.remoteOpenings.returned('a')
    flush()
    expect(mod.remoteOpenings.retained('a')).toBe(opening.submission)
    mod.remoteOpenings.settle('a')
    flush()
    expect(mod.remoteOpenings.pending('a')).toBe(false)
    expect(mod.remoteOpenings.toSend('a')).toBeUndefined()
    expect(mod.remoteOpenings.retained('a')).toBeUndefined()
  })
})

describe('remote chat operation bounds', () => {
  test('large conversation projections parse once per row, reuse unchanged state and stay linear', async () => {
    const data = largeFixture(3, 160, 24)
    const active = data.reduce(
      (sum, entry) =>
        sum + entry.channels.filter((item) => item.lifecycleState === 'active').length,
      0
    )
    const totalChannels = data.reduce((sum, entry) => sum + entry.channels.length, 0)
    const totalAgents = data.reduce((sum, entry) => sum + entry.agents.length, 0)
    const totalReads = data.reduce((sum, entry) => sum + entry.readState.length, 0)
    const reads = emptyReadCounts()
    const countedData = countedFixture(data, reads)
    const input = countedData.map((entry) => ({
      workspace: entry.workspace,
      channels: entry.channels,
      agents: entry.agents,
      readState: entry.readState,
    }))
    const mod = await freshChat()
    const first = await measure(() => mod.remoteConversations(input))
    expect(first.value).toEqual(
      referenceConversations(
        data.map((entry) => ({
          workspace: entry.workspace,
          channels: entry.channels,
          agents: entry.agents,
          readState: entry.readState,
        }))
      )
    )
    expect(first.counts.dateParses).toBe(active)
    expect(first.counts.mapAllocs).toBeLessThanOrEqual(2 * data.length)
    expect(first.counts.arrayMethods).toBeLessThanOrEqual(1)
    expect(first.counts.arrayCallbacks).toBe(0)
    expect(first.counts.jsonParses).toBe(0)
    expect(first.counts.jsonStringifies).toBe(0)
    expect(reads.channel).toBeLessThanOrEqual(totalChannels * 9)
    expect(reads.agent).toBeLessThanOrEqual(totalAgents * 3)
    expect(reads.readState).toBeLessThanOrEqual(totalReads * 4)
    expect(reads.workspace).toBeLessThanOrEqual(data.length * 4)

    resetReadCounts(reads)
    const unchanged = await measure(() => mod.remoteConversations(input))
    expect(unchanged.value).toBe(first.value)
    expect(unchanged.counts.dateParses).toBe(0)
    expect(unchanged.counts.mapAllocs).toBe(0)
    expect(unchanged.counts.arrayMethods).toBe(0)
    expect(unchanged.counts.arrayCallbacks).toBe(0)
    expect(unchanged.counts.sortComparisons).toBe(0)
    expect(reads.channel).toBeLessThanOrEqual(totalChannels * 9)
    expect(reads.agent).toBeLessThanOrEqual(totalAgents * 3)
    expect(reads.readState).toBeLessThanOrEqual(totalReads * 4)
    expect(reads.workspace).toBeLessThanOrEqual(data.length * 4)

    // One message update: one parse, one changed row, no full rebuild of other rows.
    const changedChannel = data[1]!.channels.find((entry) => entry.lifecycleState === 'active')!
    changedChannel.updatedAt = '2028-01-01T00:00:00.000Z'
    data[1]!.readState.find((entry) => entry.channelId === changedChannel.id)!.unread = true
    resetReadCounts(reads)
    const previousRows = new Map(
      first.value.map((entry) => [`${entry.workspaceId}/${entry.channelId}`, entry])
    )
    const updated = await measure(() => mod.remoteConversations(input))
    expect(updated.counts.dateParses).toBe(1)
    expect(updated.counts.mapAllocs).toBeLessThanOrEqual(1)
    expect(updated.counts.arrayMethods).toBeLessThanOrEqual(1)
    expect(updated.counts.arrayCallbacks).toBe(0)
    expect(updated.counts.jsonParses).toBe(0)
    expect(updated.value[0]?.channelId).toBe(changedChannel.id)
    expect(updated.value[0]).not.toBe(previousRows.get(`wsp_1/${changedChannel.id}`))
    expect(
      updated.value.filter(
        (entry) => entry.channelId !== changedChannel.id || entry.workspaceId !== 'wsp_1'
      )
    ).toEqual(
      first.value.filter(
        (entry) => entry.channelId !== changedChannel.id || entry.workspaceId !== 'wsp_1'
      )
    )
    expect(reads.channel).toBeLessThanOrEqual(totalChannels * 9)

    // Reusing a row with the same timestamp does not parse it again.
    const agentTarget = data[0]!.agents.find((entry) => entry.lifecycleState === 'active')!
    agentTarget.name = 'Renamed agent'
    const renamed = await measure(() => mod.remoteConversations(input))
    expect(renamed.counts.dateParses).toBe(0)
    expect(renamed.value).toEqual(
      referenceConversations(
        data.map((entry) => ({
          workspace: entry.workspace,
          channels: entry.channels,
          agents: entry.agents,
          readState: entry.readState,
        }))
      )
    )
  })

  test('agent selection scans channels once, not once per agent, and reuses unchanged state', async () => {
    const data = largeFixture(1, 900, 60)[0]!
    const agents = data.agents
    const channels = data.channels
    const reads = emptyReadCounts()
    const countedAgents = agents.map((entry) =>
      counted(entry, () => (reads.agent += 1))
    ) as AgentSummary[]
    const countedChannels = channels.map((entry) =>
      counted(entry, () => (reads.channel += 1))
    ) as ChannelSummary[]
    const countedWorkspace = counted(data.workspace, () => (reads.workspace += 1))
    const expected = referenceAgents(data.workspace, agents, channels)
    const mod = await freshChat()
    const first = await measure(() =>
      mod.remoteAgents(countedWorkspace, countedAgents, countedChannels)
    )
    const firstChannelReads = reads.channel
    const firstAgentReads = reads.agent
    expect(first.value).toEqual(expected)
    expect(first.counts.dateParses).toBe(0)
    expect(first.counts.mapAllocs).toBe(1)
    expect(first.counts.arrayMethods).toBe(0)
    expect(first.counts.arrayCallbacks).toBe(0)
    expect(first.counts.jsonParses).toBe(0)
    expect(first.counts.jsonStringifies).toBe(0)
    expect(firstChannelReads).toBeLessThanOrEqual(channels.length * 8)
    expect(firstAgentReads).toBeLessThanOrEqual(agents.length * 6)
    expect(firstChannelReads).toBeLessThan(agents.length * channels.length)

    resetReadCounts(reads)
    const unchanged = await measure(() =>
      mod.remoteAgents(countedWorkspace, countedAgents, countedChannels)
    )
    const unchangedChannelReads = reads.channel
    const unchangedAgentReads = reads.agent
    expect(unchanged.value).toBe(first.value)
    expect(unchanged.counts.dateParses).toBe(0)
    expect(unchanged.counts.mapAllocs).toBe(0)
    expect(unchanged.counts.arrayMethods).toBe(0)
    expect(unchanged.counts.arrayCallbacks).toBe(0)
    expect(unchangedChannelReads).toBeLessThanOrEqual(channels.length * 8)
    expect(unchangedAgentReads).toBeLessThanOrEqual(agents.length * 6)
  })

  test('loader keeps fallback errors, fetches every refresh and reuses cloned unchanged data', async () => {
    const data = largeFixture(2, 90, 12)
    fixtures = data.map((entry) => ({
      workspace: entry.workspace,
      channels: entry.channels,
      agents: entry.agents,
      readState: entry.readState,
    }))
    const mod = await freshChat()
    const first = await measure(() => mod.loadRemoteConversations())
    const expected = referenceConversations(fixtures)
    expect(first.value).toEqual(expected)
    expect(first.counts.dateParses).toBe(
      data.reduce(
        (sum, entry) =>
          sum + entry.channels.filter((item) => item.lifecycleState === 'active').length,
        0
      )
    )

    // Every refresh reads the server again, even when the answer is unchanged and cloned.
    cloneReads = true
    const callsBefore = calls.channels + calls.agents + calls.readState
    const unchanged = await measure(() => mod.loadRemoteConversations())
    expect(unchanged.value).toBe(first.value)
    expect(unchanged.counts.dateParses).toBe(0)
    expect(unchanged.counts.mapAllocs).toBe(0)
    expect(calls.channels + calls.agents + calls.readState).toBeGreaterThan(callsBefore)

    // A changed channel in cloned API responses updates only that row.
    data[0]!.channels.find((entry) => entry.lifecycleState === 'active')!.updatedAt =
      '2029-01-01T00:00:00.000Z'
    const updated = await measure(() => mod.loadRemoteConversations())
    expect(updated.counts.dateParses).toBe(1)
    expect(updated.value).not.toBe(first.value)
    expect(updated.value).toEqual(referenceConversations(fixtures))

    // A failed workspace keeps its previous channels; all failed is still an error.
    failures.set('channels:wsp_0', refusal(503))
    client.listChannels.mockImplementation(async (workspaceId: string) => {
      calls.channels += 1
      const failure = failures.get(`channels:${workspaceId}`)
      if (failure) throw failure
      const found = fixtures.find((entry) => entry.workspace.id === workspaceId)
      const channels = found?.channels ?? []
      return cloneReads ? structuredClone(channels) : channels
    })
    const fallback = await mod.loadRemoteConversations()
    expect(fallback).toEqual(referenceConversations(fixtures))
    expect(fallback.some((entry) => entry.workspaceId === 'wsp_1')).toBe(true)

    failures.set('agents:wsp_1', refusal(503))
    client.listAgents.mockImplementation(async (workspaceId: string) => {
      calls.agents += 1
      const failure = failures.get(`agents:${workspaceId}`)
      if (failure) throw failure
      const found = fixtures.find((entry) => entry.workspace.id === workspaceId)
      return found?.agents ?? []
    })
    expect(await mod.loadRemoteConversations()).toEqual(referenceConversations(fixtures))
  })

  test('signed out, all-failed and deletion-pending fallback semantics are unchanged', async () => {
    const data = largeFixture(2, 8, 3)
    fixtures = data.map((entry) => ({
      workspace: entry.workspace,
      channels: entry.channels,
      agents: entry.agents,
      readState: entry.readState,
    }))
    fixtures.push({
      workspace: { id: 'wsp_deleting', name: 'Deleting', deletionPending: true },
      channels: [],
      agents: [],
      readState: [],
    })
    const mod = await freshChat()
    const list = await mod.loadRemoteConversations()
    expect(list.every((entry) => entry.workspaceId !== 'wsp_deleting')).toBe(true)

    client.listAgents.mockImplementation(async (workspaceId: string) => {
      calls.agents += 1
      if (workspaceId === 'wsp_0') throw refusal(401)
      const found = fixtures.find((entry) => entry.workspace.id === workspaceId)
      return found?.agents ?? []
    })
    const { RemoteSignedOutError } = await import('../src/lib/remote-machines')
    await expect(mod.loadRemoteConversations()).rejects.toBeInstanceOf(RemoteSignedOutError)

    const allFailed = await freshChat()
    client.listAgents.mockImplementation(defaultListAgents)
    client.listChannels.mockImplementation(async () => {
      throw refusal(503)
    })
    await expect(allFailed.loadRemoteConversations()).rejects.toThrow('No workspace answered')

    const allAgentsFailed = await freshChat()
    client.listAgents.mockImplementation(async () => {
      throw refusal(503)
    })
    await expect(allAgentsFailed.loadRemoteAgents()).rejects.toThrow('No workspace answered')
  })
})
describe('conversation fallback ordering', () => {
  const workspace = { id: 'wsp_1', name: 'Workspace' }

  function snapshot(title: string, unread: boolean): WorkspaceFixture {
    return {
      workspace,
      channels: [channel('channel', { agentId: 'agent', title })],
      agents: [agent('agent', { name: title })],
      readState: [readState('channel', { manuallyUnread: unread })],
    }
  }

  test('a discarded refresh cannot roll back the next fallback in the shell resource', async () => {
    const mod = await freshChat()
    const older = snapshot('before', false)
    const newer = snapshot('after', true)
    const release = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    client.listChannels.mockImplementationOnce(async () => {
      entered.resolve()
      await release.promise
      return older.channels
    })
    client.listAgents.mockImplementationOnce(async () => {
      await release.promise
      return older.agents
    })
    client.getReadState.mockImplementationOnce(async () => {
      await release.promise
      return { readState: older.readState }
    })

    fixtures = [older]
    const { createAsyncResource } = await import('@adea-ai/state/async-resource')
    const reads: Promise<RemoteConversation[]>[] = []
    const [rows, { refetch }] = createAsyncResource(() => {
      const read = mod.loadRemoteConversations()
      reads.push(read)
      return read
    })
    await entered.promise
    fixtures = [newer]
    refetch()
    await reads[1]
    flush()
    expect(rows()).toEqual(referenceConversations([newer]))
    release.resolve()
    expect(await reads[0]).toEqual(referenceConversations([older]))
    flush()
    expect(rows()).toEqual(referenceConversations([newer]))

    for (const kind of ['channels', 'agents', 'readState'])
      failures.set(`${kind}:${workspace.id}`, refusal(503))
    refetch()
    await reads[2]
    flush()
    expect(rows()).toEqual(referenceConversations([newer]))
  })

  test('a newer aborted read preserves an older eventual success within its workspace and page', async () => {
    const mod = await freshChat()
    const older = snapshot('before', false)
    fixtures = [older]
    const release = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    client.listChannels.mockImplementationOnce(async () => {
      entered.resolve()
      await release.promise
      return older.channels
    })
    const pending = mod.loadRemoteConversations()
    await entered.promise
    failures.set('channels:wsp_1', new DOMException('aborted', 'AbortError'))
    await expect(mod.loadRemoteConversations()).rejects.toThrow('No workspace answered')
    release.resolve()
    await pending
    expect(await mod.loadRemoteConversations()).toEqual(referenceConversations([older]))
    fixtures = [{ ...older, workspace: { id: 'wsp_other', name: 'Other' } }]
    failures.set('channels:wsp_other', refusal(503))
    await expect(mod.loadRemoteConversations()).rejects.toThrow('No workspace answered')
    fixtures = [older]
    const nextPage = await freshChat()
    await expect(nextPage.loadRemoteConversations()).rejects.toThrow('No workspace answered')
  })
})
