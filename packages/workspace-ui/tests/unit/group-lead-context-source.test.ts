import { expect, test } from 'bun:test'
import type { ChannelSummary, OpenedMessage } from '@adea-ai/types'
import {
  groupLeadContextSource,
  type GroupLeadContextClient,
} from '../../src/group-lead-context-source'

const workspaceId = 'workspace'
const channelId = 'chn_group'

const message = (
  id: string,
  sequence: number,
  sender: OpenedMessage['sender'],
  bodyText: string | undefined,
  extra: Partial<OpenedMessage> = {}
): OpenedMessage => ({
  artifactIds: [],
  channelId,
  createdAt: '2026-12-14T10:00:00.000Z',
  deleted: false,
  id,
  mentions: [],
  sender,
  sequence,
  updatedAt: '2026-12-14T10:00:00.000Z',
  version: 1,
  workspaceId,
  ...(bodyText === undefined ? {} : { bodyText }),
  ...extra,
})

const ana = { kind: 'user', userId: 'usr_ana' } as const
const ben = { kind: 'user', userId: 'usr_ben' } as const
const scout = { kind: 'agent', agentId: 'agt_scout' } as const
const writer = { kind: 'agent', agentId: 'agt_writer' } as const

const group = (extra: Partial<ChannelSummary> = {}): ChannelSummary => ({
  createdAt: '2026-12-14T10:00:00.000Z',
  id: channelId,
  isPrimaryProjectChannel: false,
  kind: 'group',
  lifecycleState: 'active',
  participants: [ana, ben, scout, writer],
  sortOrder: 0,
  title: 'Launch',
  updatedAt: '2026-12-14T10:00:00.000Z',
  version: 1,
  visibility: 'participants',
  workspaceId,
  ...extra,
})

const history = [
  message('m1', 1, ben, 'We ship on Friday.'),
  message('m2', 2, scout, 'Noted.'),
  message('m3', 3, ana, 'Draft the notes', { threadRootMessageId: 'm1' }),
  message('m4', 4, ben, 'Ana owns the notes.'),
  message('m5', 5, ana, '@Writer draft the release notes'),
]

const joined = (participant: object, joinedSequence: number, inForce = true) => ({
  inForce,
  joinedSequence,
  participant,
})

function fake(
  options: {
    channel?: ChannelSummary
    failNames?: boolean
    benJoined?: number
    scoutJoined?: number
    failStanding?: boolean
  } = {}
) {
  const calls: string[] = []
  const client = {
    getMessage: async (_workspace: string, id: string) => {
      calls.push(`message:${id}`)
      const found = history.find((candidate) => candidate.id === id)
      if (!found) throw new Error('not found')
      return { message: found }
    },
    getChannel: async (_workspace: string, id: string) => {
      calls.push(`channel:${id}`)
      return { channel: options.channel ?? group() }
    },
    getGroupStanding: async () => {
      if (options.failStanding) throw new Error('offline')
      return {
        standing: {
          channelId,
          members: [
            joined(ana, 0),
            joined(ben, options.benJoined ?? 0),
            joined(scout, options.scoutJoined ?? 0),
            joined(writer, 0),
            // Someone who left does not limit what the people here read.
            joined({ kind: 'user', userId: 'usr_gone' }, 5, false),
          ],
        },
      }
    },
    listMessages: async (
      _workspace: string,
      id: string,
      read: Readonly<{ beforeSequence?: number; limit?: number }>
    ) => {
      calls.push(`messages:${id}:${read.beforeSequence}:${read.limit}`)
      return {
        messages: history.filter((candidate) => candidate.sequence < (read.beforeSequence ?? 1e9)),
      }
    },
    listAddressedTurns: async (_workspace: string, id: string) => {
      calls.push(`turns:${id}`)
      return {
        nextAfter: null,
        turns: [
          { agentId: 'agt_scout', leadTurnIntentId: 'intent-scout' },
          { agentId: 'agt_writer', leadTurnIntentId: 'intent-writer' },
        ],
      }
    },
    listWorkspaceMembers: async () => {
      if (options.failNames) throw new Error('offline')
      return {
        members: [
          { userId: 'usr_ana', displayName: 'Ana', role: 'member' },
          { userId: 'usr_ben', displayName: 'Ben', role: 'admin' },
        ],
      }
    },
    listAgents: async () => {
      if (options.failNames) throw new Error('offline')
      return [
        { id: 'agt_scout', name: 'Scout' },
        { id: 'agt_writer', name: 'Writer' },
      ]
    },
  } as unknown as GroupLeadContextClient
  return { client, calls }
}

test('a group turn carries what the addresser read of the group, by name, for the asked agent', async () => {
  const { client, calls } = fake()
  const source = groupLeadContextSource({ client, workspaceId })
  const json = await source({ intentId: 'intent-writer', messageId: 'm5' })
  expect(json).toBeDefined()
  const context = JSON.parse(json!)
  expect(context.schemaVersion).toBe('lead-context/v1')
  expect(context.instructions).toContain('You are Writer, in a group conversation called "Launch".')
  expect(context.instructions).toContain('People in the group: Ana, Ben.')
  expect(context.instructions).toContain('Agents in the group: Scout, Writer.')
  expect(context.instructions).toContain('Ana asked you this turn')
  // Thread replies and the prompt itself stay out; the rest is labelled by author.
  expect(context.context).toBe('Ben: We ship on Friday.\nScout: Noted.\nBen: Ana owns the notes.')
  // The history read ends at the trigger: nothing after it reaches the agent.
  expect(calls).toContain(`messages:${channelId}:6:100`)
})

test('what was said before someone in the group joined is not told to the agent', async () => {
  const { client } = fake({ benJoined: 4 })
  const json = await groupLeadContextSource({ client, workspaceId })({
    intentId: 'intent-writer',
    messageId: 'm5',
  })
  expect(JSON.parse(json!).context).toBe('Ben: Ana owns the notes.')
})

test('an agent added later is not told what was said before it joined, and the others still are', async () => {
  const { client } = fake({ scoutJoined: 4 })
  const told = async (intentId: string) =>
    JSON.parse(
      (await groupLeadContextSource({ client, workspaceId })({ intentId, messageId: 'm5' }))!
    ).context
  expect(await told('intent-scout')).toBe('Ben: Ana owns the notes.')
  expect(await told('intent-writer')).toBe(
    'Ben: We ship on Friday.\nScout: Noted.\nBen: Ana owns the notes.'
  )
})

test('without knowing who reads what, no history is told to the agent', async () => {
  const { client } = fake({ failStanding: true })
  const json = await groupLeadContextSource({ client, workspaceId })({
    intentId: 'intent-writer',
    messageId: 'm5',
  }).catch(() => undefined)
  expect(json).toBeUndefined()
})

test('an answer to someone else is still told to the agent asked by this person', async () => {
  const { client } = fake()
  const json = await groupLeadContextSource({ client, workspaceId })({
    intentId: 'intent-scout',
    messageId: 'm5',
  })
  expect(JSON.parse(json!).context).toBe(
    'Ben: We ship on Friday.\nScout: Noted.\nBen: Ana owns the notes.'
  )
})

test('a direct conversation has no group context and reads no history', async () => {
  const { client, calls } = fake({
    channel: group({ kind: 'direct_agent', participants: [ana, scout], agentId: 'agt_scout' }),
  })
  expect(
    await groupLeadContextSource({ client, workspaceId })({ intentId: 'i', messageId: 'm5' })
  ).toBeUndefined()
  expect(calls.some((call) => call.startsWith('messages:'))).toBe(false)
})

test('an intent without an addressed turn falls back to the group’s only agent', async () => {
  const { client } = fake({ channel: group({ participants: [ana, ben, writer] }) })
  const json = await groupLeadContextSource({ client, workspaceId })({
    intentId: 'intent-unknown',
    messageId: 'm5',
  })
  expect(JSON.parse(json!).instructions).toContain('You are Writer')
})

test('names that cannot be read stay generic rather than leaking ids', async () => {
  const { client } = fake({ failNames: true })
  const json = await groupLeadContextSource({ client, workspaceId })({
    intentId: 'intent-writer',
    messageId: 'm5',
  })
  const context = JSON.parse(json!)
  expect(context.context).not.toContain('usr_')
  expect(context.instructions).not.toContain('agt_')
  expect(context.context).toContain('A member: We ship on Friday.')
})
