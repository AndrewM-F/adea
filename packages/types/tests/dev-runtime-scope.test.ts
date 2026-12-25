import { expect, test } from 'bun:test'

import { sameScope, scopeKey } from '../src/dev-runtime-scope'

const scope = { accountId: 'a', workspaceId: 'w', runtimeNodeId: 'n' }

test('scopes match only when account, workspace and machine all match', () => {
  expect(sameScope(scope, { ...scope })).toBe(true)
  for (const field of ['accountId', 'workspaceId', 'runtimeNodeId'] as const)
    expect(sameScope(scope, { ...scope, [field]: 'other' })).toBe(false)
})

test('an absent scope matches nothing, not even another absent one', () => {
  expect(sameScope(scope, undefined)).toBe(false)
  expect(sameScope(undefined, scope)).toBe(false)
  expect(sameScope(undefined, undefined)).toBe(false)
})

test('a key names all three parts', () => {
  expect(scopeKey(scope)).toBe('a/w/n')
})
