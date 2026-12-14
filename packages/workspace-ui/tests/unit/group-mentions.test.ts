// #388: a cloud group (no `groupTurns`, only its lead runs) offers the same @ list as a group on this
// machine, and an @mention addresses the Agent by identity in the message's explicit request, never
// as a mention the server would have to read as a name.
import { expect, test } from 'bun:test'
import type { AgentSummary, ChannelSummary } from '@adea-ai/types'

import {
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
