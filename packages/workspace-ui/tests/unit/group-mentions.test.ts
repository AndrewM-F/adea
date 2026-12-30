// #388: a cloud group (no `groupTurns`, only its lead runs) offers the same @ list as a group on this
// machine, and an @mention addresses the Agent by identity in the message's explicit request, never
// as a mention the server would have to read as a name.
import { expect, test } from 'bun:test'
import type { AgentSummary, ChannelSummary } from '@adea-ai/types'

import { agentLabels } from '../../src/agent-code'
import {
  draftMentions,
  groupAddressedAgentIds,
  groupMentionAgents,
  groupMessageFields,
} from '../../src/group-mentions'

const agent = (id: string, name: string) =>
  ({ id, name, workspaceId: 'wsp', lifecycleState: 'active' }) as AgentSummary
const agents = [agent('aria', 'Aria'), agent('scout', 'Scout'), agent('other', 'Other')]

const cloudGroup = {
  id: 'group-1',
  kind: 'group',
  lifecycleState: 'active',
  participants: [
    { kind: 'user', userId: 'me' },
    { kind: 'user', userId: 'dana' },
    { kind: 'agent', agentId: 'aria' },
    { kind: 'agent', agentId: 'scout' },
  ],
  title: 'Launch',
  visibility: 'participants',
  workspaceId: 'wsp',
} as unknown as ChannelSummary

const rheas = [agent('1a2b-x', 'Rhea'), agent('9f8e-y', 'Rhea'), agent('octy', 'Octy')]

test('a name two Agents share asks neither until one is picked, and then only that one', () => {
  const none = draftMentions('@Rhea and @octy, please look', rheas, new Set())
  expect(none).toEqual({ agentIds: ['octy'], ambiguous: ['Rhea'] })
  expect(draftMentions('@Rhea, please look', rheas, new Set(['9f8e-y']))).toEqual({
    agentIds: ['9f8e-y'],
    ambiguous: [],
  })
})

test('an Agent picked earlier is not asked by a message that does not name it', () => {
  expect(draftMentions('Thanks, all good', rheas, new Set(['9f8e-y', 'octy']))).toEqual({
    agentIds: [],
    ambiguous: [],
  })
})

test('Agents of one name carry their codes in a list, and others only their names', () => {
  expect(agentLabels(rheas, ({ name }) => name)).toEqual(['Rhea · 1a2b', 'Rhea · 9f8e', 'Octy'])
})

test("a cloud group's @ list offers only the group's Agents", () => {
  expect(groupMentionAgents(cloudGroup, agents).map(({ id }) => id)).toEqual(['aria', 'scout'])
})

test('an @mention in a cloud group joins the picked recipients, by identity and once each', () => {
  const addressed = groupAddressedAgentIds(
    cloudGroup,
    ['aria'],
    [
      { kind: 'agent', agentId: 'scout' },
      { kind: 'agent', agentId: 'aria' },
      { kind: 'agent', agentId: 'other' },
      { kind: 'user', userId: 'dana' },
    ]
  )
  expect(addressed).toEqual(['aria', 'scout'])
  expect(groupMessageFields(addressed, { fundingSource: 'byo_api' })).toEqual({
    mentions: [],
    groupAddressRequest: {
      schemaVersion: 'group-address/v1',
      agentIds: ['aria', 'scout'],
      requestedPayer: { fundingSource: 'byo_api' },
    },
  })
})

test('a message that addresses no Agent carries no request', () => {
  expect(groupMessageFields(groupAddressedAgentIds(cloudGroup, [], []), undefined)).toEqual({
    mentions: [],
  })
})
