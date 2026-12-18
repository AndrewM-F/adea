import { expect, test } from 'bun:test'

import {
  externalAgentProjection,
  externalAgentProjectionFromJoin,
} from '../../src/external-agent-projection'

test('an external agent shows its link, shared context and no groups yet', () => {
  const shown = externalAgentProjection({
    provider: 'grok_bot',
    state: 'ready',
    setupDone: true,
  })
  expect(shown).toEqual({
    provider: 'grok_bot',
    state: 'ready',
    webhookSet: true,
    sharedContext: true,
    groups: false,
  })
  expect(Object.isFrozen(shown)).toBe(true)
})

test('a left join with no binding projects nothing; a bound row projects its link', () => {
  expect(
    externalAgentProjectionFromJoin({ provider: null, state: null, setupDone: null })
  ).toBeUndefined()
  expect(
    externalAgentProjectionFromJoin({ provider: 'openai_dot', state: null, setupDone: false })
  ).toBeUndefined()
  expect(
    externalAgentProjectionFromJoin({ provider: 'openai_dot', state: 'ready', setupDone: null })
  ).toBeUndefined()
  expect(
    externalAgentProjectionFromJoin({
      provider: 'openai_dot',
      state: 'ready',
      setupDone: false,
    })
  ).toEqual({
    provider: 'openai_dot',
    state: 'ready',
    webhookSet: false,
    sharedContext: true,
    groups: false,
  })
})
