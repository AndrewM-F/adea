// Mac check of !885: Search from Dev view switched the app to Agent view before the palette even
// opened. It opens over the view on show; only a result that lives in Agent view switches to it.
import { expect, test } from 'bun:test'

import { searchResultOpensAgentView } from '../../src/search-result-view'

test('only a result that lives in Agent view takes the person there', () => {
  for (const kind of ['channel', 'message', 'agent', 'artifact', 'task'] as const)
    expect(searchResultOpensAgentView({ kind })).toBe(true)
  for (const kind of ['settings', 'action', 'project'] as const)
    expect(searchResultOpensAgentView({ kind })).toBe(false)
})
