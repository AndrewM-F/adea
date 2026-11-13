import { describe, it } from 'bun:test'
import assert from 'node:assert/strict'
import type { ChannelSummary } from '@adea-ai/types'

import { remoteConversations } from '../src/lib/remote-chat'

function channel(
  id: string,
  updatedAt: string,
  extra: Partial<ChannelSummary> = {}
): ChannelSummary {
  return {
    createdAt: updatedAt,
    id,
    isPrimaryProjectChannel: false,
    kind: 'direct_agent',
    lifecycleState: 'active',
    participants: [],
    sortOrder: 0,
    title: `Chat ${id}`,
    updatedAt,
    version: 1,
    visibility: 'participants',
    workspaceId: 'wsp_1',
    ...extra,
  }
}

describe('remoteConversations', () => {
  it('lists active conversations across workspaces, most recent first', () => {
    const list = remoteConversations([
      {
        workspace: { id: 'wsp_1', name: 'Home' },
        channels: [
          channel('a', '2026-11-13T01:00:00Z'),
          channel('b', '2026-11-13T03:00:00Z', { lifecycleState: 'archived' }),
        ],
      },
      {
        workspace: { id: 'wsp_2', name: 'Adea' },
        channels: [channel('c', '2026-11-13T02:00:00Z', { kind: 'group', workspaceId: 'wsp_2' })],
      },
    ])
    assert.deepEqual(
      list.map((entry) => [entry.channelId, entry.workspaceName, entry.kind]),
      [
        ['c', 'Adea', 'group'],
        ['a', 'Home', 'direct_agent'],
      ]
    )
  })
})
