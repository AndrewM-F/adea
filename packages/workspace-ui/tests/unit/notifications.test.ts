import { describe, expect, test } from 'bun:test'

import { canonicalNotificationHref } from '../../src/notifications'

describe('canonical notification links', () => {
  test('routes only through canonical workspace identities', () => {
    expect(
      canonicalNotificationHref({
        channelId: 'channel/1',
        messageId: 'message 1',
        taskId: 'task-1',
        workspaceId: 'workspace-1',
      })
    ).toBe('/?workspace=workspace-1&channel=channel%2F1&message=message+1&task=task-1')
  })
})
