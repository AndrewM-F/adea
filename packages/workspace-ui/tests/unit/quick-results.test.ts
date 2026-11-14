import { expect, test } from 'bun:test'
import type { WorkspaceSearchResult } from '@adea-ai/types'

const { matchQuickResults } = await import('../../src/workspace-utility-dialogs')

const destination = (index: number): WorkspaceSearchResult => ({
  id: `channel-${index}`,
  kind: 'channel',
  label: `Conversation ${index}`,
  secondary: 'Group conversation',
  workspaceId: 'workspace-1',
})

const destinations = [
  ...Array.from({ length: 40 }, (_, index) => destination(index)),
  {
    id: 'workspace-settings',
    kind: 'settings',
    label: 'Workspace settings',
    secondary: 'Account, appearance, input, privacy, and capabilities',
    workspaceId: 'workspace-1',
  } satisfies WorkspaceSearchResult,
]

test('a destination past the first screenful is still found by search', () => {
  expect(matchQuickResults(destinations, 'Workspace settings').map(({ id }) => id)).toEqual([
    'workspace-settings',
  ])
  expect(matchQuickResults(destinations, 'Conversation 37').map(({ id }) => id)).toContain(
    'channel-37'
  )
})

test('only the shown rows are capped', () => {
  expect(matchQuickResults(destinations, '')).toHaveLength(30)
  expect(matchQuickResults(destinations, 'Conversation')).toHaveLength(30)
})
